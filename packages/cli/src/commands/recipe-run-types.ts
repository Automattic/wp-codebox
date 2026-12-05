import type { AgentTerminalResult, ArtifactBundle, HostToolDefinition, ArtifactPackageProvenance, BenchResults, ExecutionResult, PreviewLease, RecipeRunSummary, RuntimeInfo, RuntimePolicy, RuntimeRunRecord, TypedArtifactRef, WorkspaceRecipe, WorkspaceRecipeFuzzCasePhase } from "@automattic/wp-codebox-core"
import type { RecipeDryRunOutput, RecipeDryRunSiteSeed, RecipeDryRunStagedFile } from "../recipe-dry-run.js"
import type { AgentSandboxResultSummary, AgentTaskSingleResult, RecipeReplayStatusSummary, SandboxCompletionOutcome } from "../recipe-evidence.js"
import type { RecipeExternalServiceBoundaryHostCorrelation } from "../recipe-external-services.js"
import type { RecipeValidationIssue, RecipeWorkflowPhase } from "../recipe-validation.js"
import type { RunOutput } from "../runtime-command-wrappers.js"
import type { RecipeAdversarialCampaignOutput } from "../adversarial-recipe.js"
import type { RuntimeServiceEvidence } from "../runtime-services.js"
import type { RecipeSourceProvenance } from "../recipe-sources.js"

export interface RecipeRunOptions {
  recipePath: string
  recipe?: WorkspaceRecipe
  recipeDirectory?: string
  outputPath?: string
  artifactsDirectory?: string
  runRegistryDirectory?: string
  previewHoldSeconds?: number
  previewPublicUrl?: string
  previewLease?: PreviewLease
  previewPort?: number
  previewBind?: string
  previewHoldBlocking: boolean
  previewLeaseRequested: boolean
  previewLeaseChild: boolean
  previewLeaseId?: string
  previewLeaseFile?: string
  timeoutMs: number
  adversarialReplayPath?: string
  policy?: RuntimePolicy
  externalServiceWritesApproved: boolean
  json: boolean
  summary: boolean
  dryRun: boolean
  hostNodeHeapMiB?: number
  /** Run-scoped host tools, e.g. the product site page viewer. Never serialized into the recipe. */
  hostTools?: HostToolDefinition[]
}

export type RecipeRunOptionsInput = Pick<RecipeRunOptions, "recipePath"> & Partial<Omit<RecipeRunOptions, "recipePath">>

export interface RecipeValidateOptions {
  recipePath: string
  policy?: RuntimePolicy
  json: boolean
}

export interface RecipeValidateOutput {
  success: boolean
  schema: "wp-codebox/recipe-validation/v1"
  recipePath?: string
  valid: boolean
  issues: RecipeValidationIssue[]
  summary?: {
    steps: number
    mounts: number
    workspaces: number
    extraPlugins: number
    stagedFiles: number
  }
  error?: RunOutput["error"]
}

export interface RecipeRunOutput {
  success: boolean
  schema: "wp-codebox/recipe-run/v1"
  recipePath?: string
  runtime?: RuntimeInfo
  executions: RecipeExecutionResult[]
  componentContracts?: RecipeRunComponentContract[]
  preparedExtraPlugins?: RecipeRunPreparedExtraPlugin[]
  stagedFiles?: RecipeRunStagedFile[]
  fixtureDatabases?: RecipeRunFixtureDatabase[]
  siteSeeds?: RecipeRunSiteSeed[]
  distributionSetupArtifacts?: RecipeRunDistributionSetupArtifact[]
  distributionStartupProbes?: RecipeRunDistributionStartupProbe[]
  probes?: RecipeRunProbe[]
  declaredArtifacts?: RecipeRunDeclaredArtifact[]
  stepFailures?: RecipeStepFailure[]
  phaseEvidence?: RecipePhaseEvidence[]
  advisoryFailures?: RecipeAdvisoryFailure[]
  browserEvidence?: RecipeBrowserEvidence[]
  diagnostics?: RecipeRuntimeDiagnostic[]
  validation?: {
    issues: RecipeValidationIssue[]
  }
  benchResults?: BenchResults
  benchResultsList?: BenchResults[]
  agentResult?: AgentSandboxResultSummary
  agentTaskResult?: AgentTaskSingleResult
  terminalResult?: AgentTerminalResult
  completionOutcome?: SandboxCompletionOutcome
  replayStatus?: RecipeReplayStatusSummary
  fuzzRun?: RecipeFuzzRunResult
  adversarialCampaigns?: RecipeAdversarialCampaignOutput[]
  provenance?: RecipeRunProvenance
  managedRuntimeServices?: RuntimeServiceEvidence[]
  result?: RecipeRunSummary
  artifacts?: ArtifactBundle
  run?: RuntimeRunRecord
  interruption?: RecipeInterruptionMetadata
  logs?: string[]
  error?: RunOutput["error"]
}

export interface RecipeRunProvenance {
  schema: "wp-codebox/recipe-run-provenance/v1"
  packages: ArtifactPackageProvenance
  recipe?: {
    path?: string
    sha256?: string
    effectiveSha256?: string
    effectiveRecipeRef?: RecipeDiagnosticArtifactRef
  }
}

export type RecipeRunCommandOutput = (RecipeRunOutput | RecipeDryRunOutput) & { logs?: string[] }

export interface RecipeRunComponentContract {
  schema: "wp-codebox/component-contract-result/v1"
  index: number
  slug: string
  requestedPath: string
  originalPath?: string
  preparedPath?: string
  target?: string
  pluginFile?: string
  loadAs: "plugin" | "mu-plugin" | string
  activate: boolean
  status: "prepared" | "mounted" | "activated" | "failed"
  activationStatus: "not_requested" | "not_applicable" | "pending" | "activated" | "failed"
  failures: Array<Record<string, unknown>>
}

export interface RecipeRunPreparedExtraPlugin {
  schema: "wp-codebox/prepared-extra-plugin/v1"
  slug: string
  source: string
  target: string
  pluginFile: string
  loadAs: "plugin" | "mu-plugin"
  activate: boolean
  provenance: RecipeSourceProvenance
  activationStatus: "not_requested" | "not_applicable" | "pending" | "activated" | "failed"
  failures: Array<Record<string, unknown>>
}

export type RecipeExecutionResult = ExecutionResult & {
  recipePhase?: RecipeWorkflowPhase
  recipeStepIndex?: number
  recipeCommand?: string
  recipeStepMetadata?: Record<string, unknown>
  recipeArgs?: RecipeWorkflowArgsEvidence
  recipeAdvisory?: boolean
  fuzzCaseId?: string
  fuzzCaseIndex?: number
  fuzzPhase?: WorkspaceRecipeFuzzCasePhase
  fuzzStepIndex?: number
  continuationEvidence?: RecipeContinuationEvidence
}

export interface RecipeContinuationEvidence {
  schema: "wp-codebox/recipe-continuation-evidence/v1"
  policy: {
    maxIterations: number
    while: { pointer: string; equalsBytes: number; equalsSha256: string; equals?: unknown; equalsTruncated?: boolean }
    inputMappings: Array<{ from: string; to: { arg: string; pointer: string } }>
  }
  status: "completed" | "failed" | "exhausted"
  iterations: number
  executions: Array<{ iteration: number; exitCode: number; argsSha256: string; resultBytes: number; resultSha256: string; result?: unknown; resultTruncated?: boolean }>
  diagnostics?: { code: string; message: string }
}

export type RecipeContinuationProgress = Pick<RecipeContinuationEvidence, "schema" | "policy" | "iterations" | "executions">

export interface RecipeWorkflowArgsEvidence {
  schema: "wp-codebox/recipe-workflow-args/v1"
  original: string[]
  effective: string[]
  rewritten: boolean
}

export type RecipeFuzzCaseStatus = "passed" | "failed" | "skipped"

export interface RecipeFuzzRunResult {
  schema: "wp-codebox/fuzz-run-result/v1"
  sourceSchema: "wp-codebox/fuzz-run/v1"
  status: RecipeFuzzCaseStatus
  totalCases: number
  cases: RecipeFuzzCaseResult[]
}

export interface RecipeFuzzCaseResult {
  schema: "wp-codebox/fuzz-case-result/v1"
  case_id: string
  index: number
  status: RecipeFuzzCaseStatus
  timing: {
    startedAt?: string
    finishedAt?: string
    durationMs?: number
  }
  input?: Record<string, unknown>
  inputHash?: { algorithm: string; value: string }
  metadata?: Record<string, unknown>
  phases: Partial<Record<WorkspaceRecipeFuzzCasePhase, RecipeFuzzCasePhaseResult>>
  commandRefs: RecipeFuzzCaseCommandRef[]
  artifactRefs: RecipeFuzzCaseArtifactRef[]
  diagnostics: RecipeFuzzCaseDiagnostic[]
  replay: {
    seed?: string | number
    inputRef?: string
    notes?: string
    metadata?: Record<string, unknown>
  }
}

export interface RecipeFuzzCasePhaseResult {
  status: RecipeFuzzCaseStatus
  commandRefs: RecipeFuzzCaseCommandRef[]
}

export interface RecipeFuzzCaseCommandRef {
  executionIndex: number
  phase: WorkspaceRecipeFuzzCasePhase
  stepIndex: number
  command: string
  status: "completed" | "failed"
  exitCode: number
  result: Pick<ExecutionResult, "id" | "startedAt" | "finishedAt" | "stdout" | "stderr">
}

export interface RecipeFuzzCaseArtifactRef {
  name: string
  path: string
  required?: boolean
  metadata?: Record<string, unknown>
}

export interface RecipeFuzzCaseDiagnostic {
  severity: "error" | "warning" | "info"
  phase?: WorkspaceRecipeFuzzCasePhase
  commandRef?: number
  message: string
}

export interface RecipeAdvisoryFailure {
  schema: "wp-codebox/recipe-advisory-failure/v1"
  phase: RecipeWorkflowPhase
  index: number
  command: string
  status: "failed"
  error: RunOutput["error"]
  continuationEvidence?: RecipeContinuationEvidence
}

export interface RecipeStepFailure {
  schema: "wp-codebox/recipe-step-failure/v1"
  phase: RecipeWorkflowPhase
  index: number
  command: string
  metadata?: Record<string, unknown>
  startedAt: string
  finishedAt: string
  durationMs: number
  classification: "timeout" | "error"
  timeoutMs?: number
  error: RunOutput["error"]
  continuationEvidence?: RecipeContinuationEvidence
}

export interface RecipeBrowserEvidenceFileRef {
  path: string
  kind?: string
  contentType?: string
  sha256?: { algorithm: "sha256"; value: string }
}

export interface RecipeBrowserEvidence {
  schema: "wp-codebox/recipe-browser-evidence/v1"
  phase?: RecipeWorkflowPhase
  index?: number
  command: string
  metadata?: Record<string, unknown>
  status: "completed" | "failed"
  requestedUrl?: string
  finalUrl?: string
  summaryFile?: RecipeBrowserEvidenceFileRef
  files: Record<string, RecipeBrowserEvidenceFileRef | RecipeBrowserEvidenceFileRef[]>
  summary?: unknown
  externalServiceBoundaries?: RecipeExternalServiceBoundaryHostCorrelation
  scriptResult?: unknown
}

export type RecipeArtifactPointerCommandStatus = "queued" | "running" | "completed" | "failed"

export interface RecipeArtifactPointerState {
  command?: string
  commandStatus?: RecipeArtifactPointerCommandStatus
  runtime?: RuntimeInfo
  artifacts?: ArtifactBundle
  failure?: RunOutput["error"]
  phases?: RecipePhaseEvidence[]
  stepFailures?: RecipeStepFailure[]
  browserEvidence?: RecipeBrowserEvidence[]
  diagnosticArtifacts?: RecipeDiagnosticArtifactRef[]
  result?: RecipeRunSummary
  managedRuntimeServices?: RuntimeServiceEvidence[]
}

export interface RecipeEffectiveRecipeArtifact {
  schema: "wp-codebox/recipe-run-effective-recipe/v1"
  createdAt: string
  recipePath: string
  recipe: WorkspaceRecipe
  sha256: string
}

export interface RecipeDiagnosticArtifactRef {
  path: string
  kind: string
  contentType: string
  sha256?: string
}

export type RecipePhasedPluginInputStage = "collect" | "project" | "resolve" | "mount" | "activate" | "readiness"

export type RecipePhaseName = "provision_runtime_services" | "runtime_startup" | "mount_plugins" | "mount_themes" | "materialize_runtime_inputs" | "activate_plugins" | "activate_theme" | "collect_phased_plugin_input" | "project_phased_plugin_input" | "resolve_phased_plugin_input" | "mount_phased_plugins" | "activate_phased_plugins" | "phased_plugin_readiness" | "run_blueprint_steps" | "apply_distribution" | "import_fixture_databases" | "run_distribution_setup_artifacts" | "run_distribution_startup_probes" | "run_workloads" | "run_adversarial_campaigns" | "run_probes" | "collect_artifacts"

export interface RecipePhaseEvidence {
  schema: "wp-codebox/recipe-phase-evidence/v1"
  name: RecipePhaseName
  status: "completed" | "failed"
  startedAt: string
  endedAt: string
  durationMs: number
  data?: Record<string, unknown>
  error?: RunOutput["error"]
}

export interface RecipePluginRuntimeDiagnostic {
  schema: "wp-codebox/plugin-runtime-diagnostic/v1"
  severity: "error"
  phase: "setup" | "health-probe" | "runtime" | "overlay-preparation" | "backend-preparation"
  name?: string
  command?: string
  exitCode?: number
  message: string
  executionIndex?: number
}

export interface RecipePhpWasmRuntimeDiagnostic {
  schema: "wp-codebox/php-wasm-runtime-diagnostic/v1"
  severity: "error"
  phase: "preflight"
  message: string
  runtime?: Record<string, unknown>
  repair?: string
}

export interface RecipeMemoryRuntimeDiagnostic {
  schema: "wp-codebox/runtime-memory-diagnostic/v1"
  severity: "error"
  kind: "host-v8-oom" | "php-wasm-oom"
  message: string
  replay?: string
}

export interface RecipePhaseDiagnostic {
  schema: "wp-codebox/recipe-phase-diagnostic/v1"
  severity: "error"
  phase: RecipePhaseName
  pluginFile?: string
  command?: string
  exitCode?: number
  message: string
  executionIndex?: number
}

export type RecipeRuntimeDiagnostic = RecipePluginRuntimeDiagnostic | RecipePhaseDiagnostic | RecipePhpWasmRuntimeDiagnostic | RecipeMemoryRuntimeDiagnostic

export interface RecipeRunSiteSeed extends Omit<RecipeDryRunSiteSeed, "dryRunOnly"> {
  action: "imported" | "skipped"
  reason?: string
  counts?: Record<string, number>
  warnings?: string[]
  provenance?: Record<string, unknown>
}

export interface RecipeRunStagedFile extends RecipeDryRunStagedFile {
  action: "staged"
}

export interface RecipeRunFixtureDatabase {
  schema: "wp-codebox/fixture-database-result/v1"
  index: number
  name: string
  version: string
  source: string
  format: "sql"
  action: "imported" | "skipped"
  reset: {
    strategy: "none" | "truncate-tables"
    tables: string[]
  }
  identity: {
    name: string
    version: string
    sourceSha256: string
  }
  counts?: Record<string, number>
  metadata?: Record<string, unknown>
}

export interface RecipeRunDistributionSetupArtifact {
  schema: "wp-codebox/distribution-setup-artifact-result/v1"
  index: number
  name: string
  type: "sql"
  source: string
  action: "applied"
  command: string
  args: string[]
  exitCode: number
  stdout: string
  stderr: string
  identity: {
    name: string
    sourceSha256: string
  }
  counts?: Record<string, number>
  metadata?: Record<string, unknown>
}

export interface RecipeRunProbe {
  schema: "wp-codebox/recipe-probe-result/v1"
  index: number
  name: string
  status: "passed" | "failed"
  command: string
  args: string[]
  exitCode: number
  stdout: string
  stderr: string
  parsedJson?: unknown
  allowFailure: boolean
  metadata?: Record<string, unknown>
}

export interface RecipeRunDistributionStartupProbe {
  schema: "wp-codebox/distribution-startup-probe-result/v1"
  index: number
  name: string
  type: "http" | "browser" | "wp-cli" | "php"
  status: "passed" | "failed" | "skipped"
  command?: string
  args?: string[]
  exitCode?: number
  stdout?: string
  stderr?: string
  reason?: string
  missingCommand?: string
  url?: string
  expectStatus?: number
  availableCommands?: string[]
  metadata?: Record<string, unknown>
}

export interface RecipeRunDeclaredArtifact {
  schema: "wp-codebox/recipe-declared-artifact-result/v1"
  index: number
  name: string
  path: string
  required: boolean
  status: "collected" | "missing" | "failed" | "oversized" | "sensitive" | "skipped"
  exists: boolean
  type?: "file" | "directory" | "other"
  size?: number
  sha256?: string
  parsedJson?: unknown
  materialized?: TypedArtifactRef
  metadata?: Record<string, unknown>
  error?: RunOutput["error"]
  diagnostics?: Record<string, unknown>
}

export type RecipeInterruptionSignal = "SIGINT" | "SIGTERM" | "SIGHUP"
export type RecipeInterruptionReason = "signal" | "parent-disconnect" | "stdio-closed" | "run-cancellation-request"

export interface RecipeInterruptionMetadata {
  signal: RecipeInterruptionSignal
  reason: RecipeInterruptionReason
  receivedAt: string
  artifactsFinalized: boolean
}

export interface RecipeInterruptionController {
  readonly metadata: RecipeInterruptionMetadata | undefined
  readonly signal: AbortSignal
  install(): void
  dispose(): void
  interruptible<T>(promise: Promise<T>): Promise<T>
  requestCancellation(): void
  throwIfInterrupted(): void
  propagateIfInterrupted(): void
  clear(): void
}
