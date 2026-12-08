import type { ArtifactBundle, ExecutionResult, RuntimeInfo } from "@automattic/wp-codebox-core"
import type { ArtifactBundleVerificationResult } from "@automattic/wp-codebox-core/artifacts"
import { isSensitiveKey, redactString } from "@automattic/wp-codebox-core/internals"
import { wantsJsonOutput } from "./json-output-flag.js"

interface CliError {
  name: string
  message: string
  code?: string
  [key: string]: unknown
}

interface RunOutputLike {
  success: boolean
  runtime?: RuntimeInfo
  execution?: ExecutionResult
  artifacts?: ArtifactBundle
  error?: CliError
}

interface RecipeRunOutputLike extends RunOutputLike {
  executions?: ExecutionResult[]
  dryRun?: boolean
  plan?: {
    workflow?: { steps?: unknown[] }
    mounts?: unknown[]
    workspaces?: unknown[]
    extra_plugins?: unknown[]
    siteSeeds?: unknown[]
    stagedFiles?: unknown[]
  }
  validation?: {
    issues?: Array<{ code: string; path: string; message: string }>
  }
}

interface RecipeValidateOutputLike {
  recipePath?: string
  valid: boolean
  issues: Array<{ code: string; path: string; message: string }>
  summary?: {
    steps: number
    mounts: number
    workspaces: number
    extraPlugins: number
    stagedFiles?: number
  }
}

interface BlueprintValidateOutputLike extends RunOutputLike {
  blueprintPath?: string
}

interface BatchOutputLike {
  concurrency: number
  total: number
  completed: number
  runs: Array<RunOutputLike & { index: number; task: string }>
}

interface CommandCatalogOutputLike {
  commands: Array<{
    id: string
    description: string
    acceptedArgs: Array<{ name: string; required?: boolean }>
    outputShape: string
    policyRequirement: string
  }>
}

interface RecipeSchemaOutputLike {
  id: string
  jsonSchema: Record<string, unknown>
}

export async function captureStdout<T>(callback: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = []
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
    logs.push(typeof chunk === "string" ? chunk : chunk.toString())

    if (typeof encodingOrCallback === "function") {
      encodingOrCallback()
    } else if (callback) {
      callback()
    }

    return true
  }) as typeof process.stdout.write

  try {
    return { result: await callback(), logs: logs.map((log) => log.trim()).filter(Boolean) }
  } finally {
    process.stdout.write = write
  }
}

const MAX_ERROR_DEPTH = 8
const MAX_ERROR_ENTRIES = 50
const MAX_ERROR_NODES = 500
// This is the complete UTF-8, pretty-printed failure response limit.
export const MAX_ERROR_OUTPUT_BYTES = 192 * 1024
const MAX_ERROR_SERIALIZATION_BYTES = 160 * 1024
const MAX_DIAGNOSTIC_DETAILS_BYTES = 8 * 1024
const MAX_ERROR_STRING_BYTES = 8 * 1024

export function serializeError(error: unknown): CliError {
  const budget = new ErrorSerializationBudget(MAX_ERROR_SERIALIZATION_BYTES)
  const serialized = serializeErrorValue(error, 0, new WeakSet(), budget)
  return isCliError(serialized) ? serialized : { name: "Error", message: errorMessage(error) }
}

class ErrorSerializationBudget {
  bytes = 0
  nodes = 0
  exhausted = false

  constructor(private readonly maximumBytes = MAX_ERROR_SERIALIZATION_BYTES) {}

  canAdd(value: unknown): boolean {
    const bytes = Buffer.byteLength(JSON.stringify(value))
    if (this.nodes >= MAX_ERROR_NODES || this.bytes + bytes > this.maximumBytes) {
      this.exhausted = true
      return false
    }
    this.nodes += 1
    this.bytes += bytes
    return true
  }
}

function serializeErrorValue(value: unknown, depth: number, seen: WeakSet<object>, budget: ErrorSerializationBudget): unknown {
  if (!budget.canAdd(typeof value)) {
    return truncation("output-budget")
  }
  if (isBinary(value)) {
    const binary = { type: binaryType(value), byteLength: binaryByteLength(value), omitted: true }
    return budget.canAdd(binary) ? binary : truncation("output-budget")
  }
  if (typeof value === "string") {
    return budgetedString(value, budget)
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value
  }
  if (typeof value === "bigint") {
    return budgetedString(`${value}n`, budget)
  }
  if (typeof value === "undefined") {
    return undefined
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return { type: typeof value, omitted: true }
  }
  if (depth >= MAX_ERROR_DEPTH) {
    return truncation("max-depth")
  }

  if (seen.has(value)) {
    return truncation("circular-reference")
  }
  seen.add(value)

  if (value instanceof Error) {
    const name = safeProperty(value, "name")
    const message = safeProperty(value, "message")
    const code = safeProperty(value, "code")
    const causeValue = safeProperty(value, "cause")
    // Reserve the identity needed to diagnose this error before traversing extras.
    const serializedName = budgetedText(typeof name === "string" ? name : "Error", "Error", budget)
    const serializedMessage = budgetedText(typeof message === "string" ? message : "Unknown error", "Unknown error", budget)
    const serializedCode = typeof code === "string" ? budgetedText(code, undefined, budget) : undefined
    const extras = serializeEntries(value, depth, seen, budget, new Set(["name", "message", "stack", "cause", "code"]))
    const cause = causeValue === undefined ? undefined : serializeErrorValue(causeValue, depth + 1, seen, budget)
    return {
      name: serializedName,
      message: serializedMessage,
      ...(serializedCode === undefined ? {} : { code: serializedCode }),
      ...extras,
      ...(cause === undefined ? {} : { cause }),
    }
  }

  if (Array.isArray(value)) {
    const entries: unknown[] = []
    for (let index = 0; index < Math.min(value.length, MAX_ERROR_ENTRIES); index += 1) {
      entries.push(serializeErrorValue(safeProperty(value, String(index)), depth + 1, seen, budget))
    }
    return value.length > MAX_ERROR_ENTRIES ? [...entries, truncation("max-entries", value.length - MAX_ERROR_ENTRIES)] : entries
  }

  return serializeEntries(value, depth, seen, budget)
}

function serializeEntries(value: object, depth: number, seen: WeakSet<object>, budget: ErrorSerializationBudget, excluded = new Set<string>()): Record<string, unknown> {
  const output: Record<string, unknown> = {}
  const keys = safeEnumerableKeys(value).filter((key) => !excluded.has(key))
  for (const key of keys.slice(0, MAX_ERROR_ENTRIES)) {
    const descriptor = safeDescriptor(value, key)
    if (!descriptor) continue
    const outputKey = boundedKey(key)
    if (!budget.canAdd(outputKey)) {
      output.serialization = truncation("output-budget")
      return output
    }
    // Define untrusted keys as data properties so __proto__ cannot change the output prototype.
    Object.defineProperty(output, outputKey, {
      value: isSensitiveKey(key) ? "[redacted]" : "value" in descriptor ? serializeErrorValue(descriptor.value, depth + 1, seen, budget) : truncation("accessor-property"),
      enumerable: true,
      configurable: true,
      writable: true,
    })
    if (budget.exhausted) {
      output.serialization = truncation("output-budget")
      return output
    }
  }
  if (keys.length > MAX_ERROR_ENTRIES && !output.serialization) {
    output.serialization = truncation("max-entries", keys.length - MAX_ERROR_ENTRIES)
  }
  return output
}

function safeEnumerableKeys(value: object): string[] {
  try {
    return Object.keys(value)
  } catch {
    return []
  }
}

function safeDescriptor(value: object, key: string): PropertyDescriptor | undefined {
  try {
    return Object.getOwnPropertyDescriptor(value, key)
  } catch {
    return undefined
  }
}

function safeProperty(value: object, key: string): unknown {
  let current: object | null = value
  while (current) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor) return "value" in descriptor ? descriptor.value : undefined
      current = Object.getPrototypeOf(current)
    } catch {
      return undefined
    }
  }
  return undefined
}

function boundedKey(key: string): string {
  if (isSensitiveKey(key)) return "[redacted]"
  const redacted = redactString(key)
  return Buffer.byteLength(redacted) <= MAX_ERROR_STRING_BYTES ? redacted : `${Buffer.from(redacted).subarray(0, MAX_ERROR_STRING_BYTES).toString("utf8")}...[truncated]`
}

function truncation(reason: string, omittedEntries?: number): Record<string, unknown> {
  return { omitted: true, reason, ...(omittedEntries === undefined ? {} : { omittedEntries }) }
}

function isCliError(value: unknown): value is CliError {
  return Boolean(value && typeof value === "object" && typeof (value as CliError).name === "string" && typeof (value as CliError).message === "string")
}

function errorMessage(value: unknown): string {
  if (typeof value === "string") return boundedText(value)
  if (value instanceof Error) {
    const message = safeProperty(value, "message")
    return boundedText(typeof message === "string" ? message : "Unknown error")
  }
  try {
    return boundedText(String(value))
  } catch {
    return "Unknown error"
  }
}

function budgetedString(value: string, budget: ErrorSerializationBudget): string | Record<string, unknown> {
  const bounded = boundedString(value)
  return budget.canAdd(bounded) ? bounded : truncation("output-budget")
}

function boundedString(value: string): string | { value: string; truncated: true; originalByteLength: number } {
  const redacted = redactString(value)
  const bytes = Buffer.byteLength(redacted)
  if (bytes <= MAX_ERROR_STRING_BYTES) {
    return redacted
  }
  return { value: Buffer.from(redacted).subarray(0, MAX_ERROR_STRING_BYTES).toString("utf8"), truncated: true, originalByteLength: bytes }
}

function boundedText(value: string): string {
  const bounded = boundedString(value)
  return typeof bounded === "string" ? bounded : `${bounded.value}\n[truncated; originalByteLength=${bounded.originalByteLength}]`
}

function budgetedText(value: string, fallback: string | undefined, budget: ErrorSerializationBudget): string | undefined {
  const bounded = boundedText(value)
  if (budget.canAdd(bounded)) return bounded
  if (fallback && budget.canAdd(fallback)) return fallback
  return undefined
}

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

function binaryType(value: ArrayBuffer | ArrayBufferView): string {
  if (value instanceof ArrayBuffer) return "ArrayBuffer"
  if (Buffer.isBuffer(value)) return "Buffer"
  if (value instanceof DataView) return "DataView"
  for (const constructor of [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array]) {
    if (value instanceof constructor) return constructor.name
  }
  return "ArrayBufferView"
}

function binaryByteLength(value: ArrayBuffer | ArrayBufferView): number {
  try {
    if (value instanceof ArrayBuffer) {
      const byteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get
      return typeof byteLengthGetter === "function" ? byteLengthGetter.call(value) : 0
    }
    if (value instanceof DataView) {
      const byteLengthGetter = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get
      return typeof byteLengthGetter === "function" ? byteLengthGetter.call(value) : 0
    }
    const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as { byteLength: number }
    const byteLengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get
    return typeof byteLengthGetter === "function" ? byteLengthGetter.call(value) : 0
  } catch {
    return 0
  }
}

export function cliFailureEnvelope(command: string | undefined, message: string, details: Record<string, unknown> = {}): Record<string, unknown> {
  const { error, code, ...diagnosticDetails } = details
  return {
    schema: "wp-codebox/cli-failure/v1",
    success: false,
    status: "error",
    ...(command ? { command: boundedText(command) } : {}),
    error: isCliError(error) ? error : {
      name: "Error",
      message: boundedText(message),
    },
    diagnostics: [
      {
        code: typeof code === "string" ? boundedText(code) : "cli-error",
        message: boundedText(message),
        ...serializeDiagnosticDetails(diagnosticDetails),
      },
    ],
  }
}

function serializeDiagnosticDetails(details: Record<string, unknown>): Record<string, unknown> {
  return serializeEntries(details, 0, new WeakSet(), new ErrorSerializationBudget(MAX_DIAGNOSTIC_DETAILS_BYTES))
}

export { wantsJsonOutput }

export function writeJsonFailure(command: string | undefined, message: string, details: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify(cliFailureEnvelope(command, message, details), null, 2)}\n`)
}

export function printHumanOutput(output: RunOutputLike): void {
  if (!output.success) {
    console.error(output.error?.message ?? "WP Codebox failed")
    return
  }

  console.log("WP Codebox run")
  console.log(`Runtime: ${output.runtime?.backend ?? "unknown"}`)
  console.log(`Executed: ${output.execution?.command ?? "unknown"}`)
  console.log(`Artifacts: ${output.artifacts?.directory ?? "none"}`)
  printPreviewAccess(output.artifacts)
}

export function printBootHumanOutput(output: RunOutputLike): void {
  if (!output.success) {
    console.error(output.error?.message ?? "WP Codebox boot failed")
    return
  }

  console.log("WP Codebox boot")
  console.log(`Runtime: ${output.runtime?.backend ?? "unknown"}`)
  console.log(`Artifacts: ${output.artifacts?.directory ?? "none"}`)
  printPreviewAccess(output.artifacts)
}

export function printBlueprintValidateHumanOutput(output: BlueprintValidateOutputLike): void {
  if (!output.success) {
    console.error(output.error?.message ?? "WP Codebox blueprint validation failed")
    return
  }

  console.log("WP Codebox blueprint validation")
  console.log(`Blueprint: ${output.blueprintPath ?? "inline"}`)
  console.log(`Runtime: ${output.runtime?.backend ?? "unknown"}`)
  console.log(`Artifacts: ${output.artifacts?.directory ?? "none"}`)
  printPreviewAccess(output.artifacts)
}

export function printRecipeHumanOutput(output: RecipeRunOutputLike): void {
  if (!output.success) {
    console.error(output.error?.message ?? "WP Codebox recipe failed")
    for (const issue of output.validation?.issues ?? []) {
      console.error(`- ${issue.code} ${issue.path}: ${issue.message}`)
    }
    return
  }

  if (output.dryRun) {
    console.log("WP Codebox recipe dry-run")
    console.log(`Steps: ${output.plan?.workflow?.steps?.length ?? 0}`)
    console.log(`Mounts: ${output.plan?.mounts?.length ?? 0}`)
    console.log(`Workspaces: ${output.plan?.workspaces?.length ?? 0}`)
    console.log(`Extra plugins: ${output.plan?.extra_plugins?.length ?? 0}`)
    console.log(`Site seeds: ${output.plan?.siteSeeds?.length ?? 0}`)
    console.log(`Staged files: ${output.plan?.stagedFiles?.length ?? 0}`)
    return
  }

  console.log("WP Codebox recipe")
  console.log(`Runtime: ${output.runtime?.backend ?? "unknown"}`)
  console.log(`Steps: ${output.executions?.length ?? 0}`)
  console.log(`Artifacts: ${output.artifacts?.directory ?? "none"}`)
  printPreviewAccess(output.artifacts)
}

function printPreviewAccess(artifacts: ArtifactBundle | undefined): void {
  const preview = artifacts?.preview
  if (!preview) {
    return
  }

  const access = preview.reviewerAccess
  if (access?.openUrl) {
    const lease = access.lease ? `, lease=${access.lease.status}, alignment=${access.lease.alignmentStatus ?? "unknown"}, reviewerSafe=${access.lease.reviewerSafe ? "yes" : "no"}` : ""
    console.log(`Preview: ${access.openUrl} (${access.status}, ${access.mode}${lease})`)
    return
  }

  if (access?.reason) {
    const lease = access.lease ? `, lease=${access.lease.status}, alignment=${access.lease.alignmentStatus ?? "unknown"}, reviewerSafe=${access.lease.reviewerSafe ? "yes" : "no"}` : ""
    console.log(`Preview: ${access.status} (${access.reason}${lease})`)
    return
  }

  console.log(`Preview: ${preview.status}`)
}

export function printRecipeValidateHumanOutput(output: RecipeValidateOutputLike): void {
  console.log("WP Codebox recipe validation")
  console.log(`Recipe: ${output.recipePath ?? "unknown"}`)
  console.log(`Valid: ${output.valid ? "yes" : "no"}`)
  if (output.summary) {
    console.log(`Steps: ${output.summary.steps}`)
    console.log(`Mounts: ${output.summary.mounts}`)
    console.log(`Workspaces: ${output.summary.workspaces}`)
    console.log(`Extra plugins: ${output.summary.extraPlugins}`)
    if (output.summary.stagedFiles !== undefined) {
      console.log(`Staged files: ${output.summary.stagedFiles}`)
    }
  }

  for (const issue of output.issues) {
    console.log(`- ${issue.code} ${issue.path}: ${issue.message}`)
  }
}

export function printArtifactVerifyHumanOutput(output: ArtifactBundleVerificationResult): void {
  console.log("WP Codebox artifact bundle verification")
  console.log(`Bundle: ${output.bundleDirectory}`)
  console.log(`Valid: ${output.valid ? "yes" : "no"}`)
  for (const violation of output.violations) {
    console.log(`- ${violation.code} ${violation.path}: ${violation.message}`)
  }
}

export function printBatchHumanOutput(output: BatchOutputLike): void {
  console.log("WP Codebox batch")
  console.log(`Runs: ${output.completed}/${output.total} completed`)
  console.log(`Concurrency: ${output.concurrency}`)
  for (const run of output.runs) {
    console.log(`${run.success ? "ok" : "fail"} #${run.index + 1}: ${run.task}`)
    if (run.artifacts?.directory) {
      console.log(`  Artifacts: ${run.artifacts.directory}`)
    }
  }
}

export function printCommandCatalogHumanOutput(output: CommandCatalogOutputLike): void {
  console.log("WP Codebox commands")
  for (const command of output.commands) {
    const requiredArgs = command.acceptedArgs.filter((arg) => arg.required).map((arg) => arg.name)
    console.log(`${command.id}: ${command.description}`)
    if (requiredArgs.length > 0) {
      console.log(`  Required args: ${requiredArgs.join(", ")}`)
    }
    console.log(`  Output: ${command.outputShape}`)
    console.log(`  Policy: ${command.policyRequirement}`)
  }
}

export function printRecipeSchemaHumanOutput(output: RecipeSchemaOutputLike): void {
  const properties = output.jsonSchema.properties && typeof output.jsonSchema.properties === "object" ? Object.keys(output.jsonSchema.properties) : []
  console.log("WP Codebox recipe schema")
  console.log(`Schema: ${output.id}`)
  console.log(`Top-level fields: ${properties.join(", ")}`)
}

export function printRuntimeDescriptorHumanOutput(output: { schema: string; readiness: { status: string }; capabilities: readonly string[]; contractManifest: { schema: string } }): void {
  console.log("WP Codebox runtime descriptor")
  console.log(`Schema: ${output.schema}`)
  console.log(`Readiness: ${output.readiness.status}`)
  console.log(`Contract manifest: ${output.contractManifest.schema}`)
  console.log(`Capabilities: ${output.capabilities.join(", ")}`)
}
