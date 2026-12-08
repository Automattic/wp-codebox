import { spawn } from "node:child_process"
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { closeSync, openSync } from "node:fs"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import { dirname, join, resolve } from "node:path"
import { defaultRunRegistryDirectory, type BrowserInteractionStep } from "@automattic/wp-codebox-core"
import { stripUndefined } from "@automattic/wp-codebox-core/internals"
import type { BrowserSession, BrowserSessionCloseResult, BrowserSessionInfo } from "@automattic/wp-codebox-playground"

export const BROWSER_SESSION_CLI_SCHEMA = "wp-codebox/browser-session-cli/v1" as const

/**
 * Registry record for a detached browser session. The control token lives only
 * in this owner-readable file; `act`/`observe`/`close` read it to reach the
 * session owner on loopback.
 */
export interface BrowserSessionRecord {
  schema: typeof BROWSER_SESSION_CLI_SCHEMA
  sessionId: string
  status: "starting" | "open" | "closed" | "failed"
  registryDirectory: string
  sessionFile: string
  artifactsDirectory: string
  target: { kind: "playground" | "existing-site"; siteUrl?: string }
  pid?: number
  endpoint?: string
  token?: string
  createdAt: string
  updatedAt: string
  info?: BrowserSessionInfo
  close?: BrowserSessionCloseResult
  error?: { name: string; message: string; code?: string }
  actCommand: string[]
  observeCommand: string[]
  closeCommand: string[]
}

interface OpenOptions {
  json: boolean
  siteUrl?: string
  playground: boolean
  wp?: string
  php?: string
  blueprintFile?: string
  artifactsDirectory?: string
  registryDirectory?: string
  sessionId?: string
  url?: string
  idleTtlMs: number
  maxLifetimeMs: number
  allowInput: boolean
  allowMutation: boolean
  allowEvaluate: boolean
  readOnly: boolean
  requestRules?: string
  browserArgs: string[]
}

interface LookupOptions {
  json: boolean
  sessionId?: string
  sessionFile?: string
  registryDirectory?: string
  stepsJson?: string
  stepsFile?: string
  screenshot: boolean
}

const READY_TIMEOUT_MS = 10 * 60_000
const REQUEST_TIMEOUT_MS = 5 * 60_000
const MAX_REQUEST_BYTES = 1024 * 1024

type PlaygroundModule = typeof import("@automattic/wp-codebox-playground")

/**
 * Only `open` and `serve` drive Playground and the browser. The per-step commands
 * (act, observe, status, close) talk to the session owner over HTTP, so they load
 * the Playground runtime lazily to keep CLI startup short.
 */
function loadPlayground(): Promise<PlaygroundModule> {
  return import("@automattic/wp-codebox-playground")
}

/** `browser-session open`: starts a detached session owner and returns once the session is open. */
export async function runBrowserSessionOpenCommand(args: string[]): Promise<number> {
  const playground = await loadPlayground()
  const options = parseOpenOptions(args, playground)
  if (!options.siteUrl === !options.playground) throw new Error("browser-session open requires exactly one target: --site-url <url> or --playground")
  if (options.sessionId && !/^[A-Za-z0-9_-]{1,64}$/.test(options.sessionId)) throw new Error("--session-id must be 1-64 letters, digits, '-' or '_'")
  // Validate the rules before starting the owner so schema errors surface here.
  if (options.requestRules) await playground.loadBrowserRequestRules(options.requestRules)
  const sessionId = options.sessionId ?? `bs_${randomUUID().replaceAll("-", "")}`
  const registryDirectory = resolve(options.registryDirectory ?? defaultRunRegistryDirectory(options.artifactsDirectory))
  const sessionFile = browserSessionFile(registryDirectory, sessionId)
  const artifactsDirectory = resolve(options.artifactsDirectory ?? join(dirname(registryDirectory), "browser-sessions", sessionId))
  const now = new Date().toISOString()
  const lookup = ["--registry", registryDirectory, "--session-id", sessionId]
  await writeRecord({
    schema: BROWSER_SESSION_CLI_SCHEMA,
    sessionId,
    status: "starting",
    registryDirectory,
    sessionFile,
    artifactsDirectory,
    target: options.siteUrl ? { kind: "existing-site", siteUrl: options.siteUrl } : { kind: "playground" },
    createdAt: now,
    updatedAt: now,
    actCommand: ["wp-codebox", "browser-session", "act", ...lookup, "--steps-json", "<json>"],
    observeCommand: ["wp-codebox", "browser-session", "observe", ...lookup],
    closeCommand: ["wp-codebox", "browser-session", "close", ...lookup],
  })

  const executable = process.argv[1]
  if (!executable) throw new Error("Unable to resolve the wp-codebox CLI entrypoint for the browser session owner")
  const logFile = join(dirname(sessionFile), `${sessionId}.log`)
  const logFd = openSync(logFile, "a")
  const child = spawn(process.execPath, [...process.execArgv, executable, "browser-session", "serve", "--session-file", sessionFile, ...withoutLookupFlags(args)], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  })
  closeSync(logFd)
  child.unref()
  await updateRecord(sessionFile, { pid: child.pid })

  const record = await waitForOpen(sessionFile, child.pid)
  printRecord(record, options.json)
  return record.status === "open" ? 0 : 1
}

/** Internal: the detached owner process that holds the browser context. */
export async function runBrowserSessionServeCommand(args: string[]): Promise<number> {
  const sessionFile = resolve(requiredValue(args, "--session-file"))
  const playground = await loadPlayground()
  const options = parseOpenOptions(args.filter((arg, index) => arg !== "--session-file" && args[index - 1] !== "--session-file"), playground)
  const record = await readRecord(sessionFile)
  let session: BrowserSession
  let closed!: () => void
  const closedPromise = new Promise<void>((resolveClosed) => { closed = resolveClosed })
  const onClose = async (result: BrowserSessionCloseResult) => {
    await updateRecord(sessionFile, { status: "closed", close: result, endpoint: undefined, token: undefined }).catch(() => undefined)
    closed()
  }
  try {
    const browserArgs = [
      ...options.browserArgs,
      ...(options.allowInput ? ["allow-input=true"] : []),
      ...(options.allowMutation ? ["allow-mutation=true"] : []),
      ...(options.allowEvaluate ? ["allow-evaluate=true"] : []),
    ]
    const common = {
      artifactsDirectory: record.artifactsDirectory,
      args: browserArgs,
      sessionId: record.sessionId,
      interactive: !options.readOnly,
      ...(options.requestRules ? { requestRules: options.requestRules } : {}),
      idleTtlMs: options.idleTtlMs,
      maxLifetimeMs: options.maxLifetimeMs,
      ...(options.url ? { startUrl: options.url } : {}),
      onClose,
    }
    session = options.siteUrl
      ? await playground.openBrowserSession({ ...common, target: playground.existingSiteBrowserTarget(options.siteUrl) })
      : await playground.openPlaygroundBrowserSession({
        ...common,
        ...(options.wp ? { wp: options.wp } : {}),
        ...(options.php ? { php: options.php } : {}),
        ...(options.blueprintFile ? { blueprint: JSON.parse(await readFile(resolve(options.blueprintFile), "utf8")) as Record<string, unknown> } : {}),
      })
  } catch (error) {
    await updateRecord(sessionFile, { status: "failed", error: serializeError(error) })
    return 1
  }

  const token = randomBytes(32).toString("hex")
  const server = createServer((req, res) => void handleRequest(session, token, req, res))
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolveListen())
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await updateRecord(sessionFile, { status: "open", endpoint: `http://127.0.0.1:${port}`, token, info: session.info() })

  const shutdown = () => void session.close().catch(() => undefined)
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
  await closedPromise
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  server.closeAllConnections?.()
  return 0
}

export async function runBrowserSessionActCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args)
  const steps = await stepsFromOptions(options)
  if (!steps) throw new Error("browser-session act requires --steps-json <json> or --steps-file <path>")
  return await callSession(options, "/act", { steps, screenshot: options.screenshot })
}

export async function runBrowserSessionObserveCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args)
  return await callSession(options, "/act", { steps: [], screenshot: options.screenshot })
}

export async function runBrowserSessionStatusCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args)
  const record = await readRecord(await resolveSessionFile(options))
  if (record.status === "open" && record.endpoint && record.token) {
    try {
      const info = await postJson(record, "/info", {})
      printJsonOrHuman({ ...publicRecord(record), info: info.body }, options.json)
      return 0
    } catch {
      // The owner exited without recording a close (killed or crashed).
      printJsonOrHuman({ ...publicRecord(record), status: "failed", error: { name: "BrowserSessionOwnerGone", message: "The browser session owner is no longer reachable." } }, options.json)
      return 1
    }
  }
  printJsonOrHuman(publicRecord(record), options.json)
  return 0
}

export async function runBrowserSessionCloseCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args)
  const sessionFile = await resolveSessionFile(options)
  const record = await readRecord(sessionFile)
  if (record.status !== "open") {
    printJsonOrHuman(publicRecord(record), options.json)
    return record.status === "closed" ? 0 : 1
  }
  return await callSession(options, "/close", {})
}

async function callSession(options: LookupOptions, path: "/act" | "/close", body: Record<string, unknown>): Promise<number> {
  const record = await readRecord(await resolveSessionFile(options))
  if (record.status !== "open" || !record.endpoint || !record.token) {
    const message = `Browser session ${record.sessionId} is ${record.status}${record.close ? ` (${record.close.reason})` : ""}.`
    printFailure(options.json, message, "browser-session-closed", record.close ?? record.error)
    return 1
  }
  const response = await postJson(record, path, body)
  if (response.status >= 400) {
    const error = (response.body as { error?: { message?: string; code?: string; diagnostic?: unknown } }).error ?? {}
    printFailure(options.json, error.message ?? `browser-session ${path.slice(1)} failed`, error.code ?? "browser-session-error", error.diagnostic)
    return 1
  }
  printJsonOrHuman(response.body, options.json)
  return (response.body as { ok?: boolean }).ok === false ? 1 : 0
}

async function handleRequest(session: BrowserSession, token: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  try {
    const presented = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer /, ""))
    const expected = Buffer.from(token)
    if (req.method !== "POST" || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      send(401, { error: { message: "unauthorized", code: "unauthorized" } })
      return
    }
    const body = await readBody(req)
    if (req.url === "/act") {
      send(200, await session.act(body.steps as BrowserInteractionStep[], { screenshot: body.screenshot === true }))
      return
    }
    if (req.url === "/info") {
      send(200, session.info())
      return
    }
    if (req.url === "/close") {
      send(200, await session.close())
      return
    }
    send(404, { error: { message: "not found", code: "not-found" } })
  } catch (error) {
    const serialized = error as { message?: string; code?: string; diagnostic?: unknown }
    send(serialized.code === "browser-session-step-refused" ? 403 : 409, { error: stripUndefined({ message: serialized.message ?? String(error), code: serialized.code, diagnostic: serialized.diagnostic }) })
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_REQUEST_BYTES) throw new Error("request body is too large")
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  const parsed = text ? JSON.parse(text) as unknown : {}
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
}

function postJson(record: BrowserSessionRecord, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(body)
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest(`${record.endpoint}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${record.token}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      timeout: REQUEST_TIMEOUT_MS,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => {
        try {
          resolveResponse({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on("timeout", () => req.destroy(new Error("browser session request timed out")))
    req.on("error", reject)
    req.end(payload)
  })
}

async function waitForOpen(sessionFile: string, pid: number | undefined): Promise<BrowserSessionRecord> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < READY_TIMEOUT_MS) {
    const record = await readRecord(sessionFile)
    if (record.status !== "starting") return record
    if (pid && !isProcessAlive(pid)) return await updateRecord(sessionFile, { status: "failed", error: { name: "BrowserSessionOwnerExited", message: "The browser session owner exited before the session opened." } })
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
  if (pid && isProcessAlive(pid)) process.kill(pid, "SIGTERM")
  return await updateRecord(sessionFile, { status: "failed", error: { name: "BrowserSessionOpenTimeout", message: "Timed out waiting for the browser session to open." } })
}

async function stepsFromOptions(options: LookupOptions): Promise<unknown[] | undefined> {
  const raw = options.stepsJson ?? (options.stepsFile ? await readFile(resolve(options.stepsFile), "utf8") : undefined)
  if (raw === undefined) return undefined
  const parsed = JSON.parse(raw) as unknown
  if (!Array.isArray(parsed)) throw new Error("browser-session act steps must be a JSON array of browser-actions steps")
  return parsed
}

function browserSessionFile(registryDirectory: string, sessionId: string): string {
  return join(registryDirectory, "browser-sessions", `${sessionId}.json`)
}

async function resolveSessionFile(options: LookupOptions): Promise<string> {
  if (options.sessionFile) return resolve(options.sessionFile)
  if (!options.sessionId) throw new Error("Missing browser session lookup: pass --session-file or --session-id (with --registry or --artifacts)")
  return browserSessionFile(resolve(options.registryDirectory ?? defaultRunRegistryDirectory(undefined)), options.sessionId)
}

async function readRecord(file: string): Promise<BrowserSessionRecord> {
  return JSON.parse(await readFile(file, "utf8")) as BrowserSessionRecord
}

async function updateRecord(file: string, update: Partial<BrowserSessionRecord>): Promise<BrowserSessionRecord> {
  const current = await readRecord(file)
  const next = { ...current, ...update, updatedAt: new Date().toISOString() }
  for (const key of Object.keys(update) as Array<keyof BrowserSessionRecord>) {
    if (update[key] === undefined) delete next[key]
  }
  return await writeRecord(next)
}

async function writeRecord(record: BrowserSessionRecord): Promise<BrowserSessionRecord> {
  await mkdir(dirname(record.sessionFile), { recursive: true })
  const temp = join(dirname(record.sessionFile), `.${record.sessionId}.${process.pid}.tmp`)
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  await chmod(temp, 0o600)
  await rename(temp, record.sessionFile)
  return record
}

/** Records printed to the terminal never include the control token. */
function publicRecord(record: BrowserSessionRecord): Omit<BrowserSessionRecord, "token"> {
  const { token: _token, ...rest } = record
  return rest
}

function printRecord(record: BrowserSessionRecord, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(publicRecord(record), null, 2)}\n`)
    return
  }
  console.log(`WP Codebox browser session: ${record.sessionId}`)
  console.log(`Status: ${record.status}`)
  if (record.info?.url) console.log(`URL: ${record.info.url}`)
  if (record.error) console.log(`Error: ${record.error.message}`)
  console.log(`Act command: ${record.actCommand.join(" ")}`)
  console.log(`Close command: ${record.closeCommand.join(" ")}`)
}

function printJsonOrHuman(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
    return
  }
  const record = value as Record<string, unknown>
  for (const key of ["session_id", "sessionId", "status", "reason", "url", "title", "error"]) {
    if (record[key] !== undefined) console.log(`${key}: ${typeof record[key] === "string" ? record[key] : JSON.stringify(record[key])}`)
  }
  if (typeof record.text === "string") console.log(`\n${record.text}`)
}

function printFailure(json: boolean, message: string, code: string, details?: unknown): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: "wp-codebox/cli-failure/v1", success: false, status: "error", command: "browser-session", error: { name: "Error", message }, diagnostics: [stripUndefined({ code, message, details })] }, null, 2)}\n`)
    return
  }
  console.error(message)
}

function parseOpenOptions(args: string[], defaults: Pick<PlaygroundModule, "BROWSER_SESSION_DEFAULT_IDLE_TTL_MS" | "BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS">): OpenOptions {
  const options: OpenOptions = { json: false, playground: false, idleTtlMs: defaults.BROWSER_SESSION_DEFAULT_IDLE_TTL_MS, maxLifetimeMs: defaults.BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS, allowInput: false, allowMutation: false, allowEvaluate: false, readOnly: false, browserArgs: [] }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    const flag = { "--json": "json", "--playground": "playground", "--allow-input": "allowInput", "--allow-mutation": "allowMutation", "--allow-evaluate": "allowEvaluate", "--read-only": "readOnly" }[arg] as keyof OpenOptions | undefined
    if (flag) {
      (options as unknown as Record<string, boolean>)[flag] = true
      continue
    }
    const [name, inlineValue] = splitFlag(arg)
    const value = inlineValue ?? args[++index]
    if (!name.startsWith("--") || value === undefined) throw new Error(`Invalid argument: ${arg}`)
    switch (name) {
      case "--site-url": options.siteUrl = value; break
      case "--wp": options.wp = value; break
      case "--php": options.php = value; break
      case "--blueprint": options.blueprintFile = value; break
      case "--artifacts": options.artifactsDirectory = value; break
      case "--registry":
      case "--run-registry": options.registryDirectory = value; break
      case "--session-id": options.sessionId = value; break
      case "--url": options.url = value; break
      case "--request-rules": options.requestRules = value.trim().startsWith("{") ? value : resolve(value.replace(/^@/, "")); break
      case "--idle-ttl": options.idleTtlMs = durationMs(value, name); break
      case "--max-lifetime": options.maxLifetimeMs = durationMs(value, name); break
      case "--arg":
        if (!/^[a-z][a-z0-9-]*=/.test(value)) throw new Error(`--arg must be key=value (browser-actions arg), got: ${value}`)
        if (/^(site-url|allow-input|allow-mutation|allow-evaluate|request-rules)=/.test(value)) throw new Error(`--arg ${value.split("=", 1)[0]} is set with its own flag`)
        options.browserArgs.push(value)
        break
      default: throw new Error(`Unknown option: ${name}`)
    }
  }
  return options
}

function parseLookupOptions(args: string[]): LookupOptions {
  const options: LookupOptions = { json: false, screenshot: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--json") { options.json = true; continue }
    if (arg === "--screenshot") { options.screenshot = true; continue }
    const [name, inlineValue] = splitFlag(arg)
    const value = inlineValue ?? args[++index]
    if (!name.startsWith("--") || value === undefined) throw new Error(`Invalid argument: ${arg}`)
    switch (name) {
      case "--session-id": options.sessionId = value; break
      case "--session-file": options.sessionFile = value; break
      case "--registry":
      case "--run-registry": options.registryDirectory = value; break
      case "--artifacts": options.registryDirectory ??= defaultRunRegistryDirectory(value); break
      case "--steps-json": options.stepsJson = value; break
      case "--steps-file": options.stepsFile = value; break
      default: throw new Error(`Unknown option: ${name}`)
    }
  }
  return options
}

function splitFlag(arg: string): [string, string | undefined] {
  const index = arg.indexOf("=")
  return index > 0 && arg.startsWith("--") ? [arg.slice(0, index), arg.slice(index + 1)] : [arg, undefined]
}

function withoutLookupFlags(args: string[]): string[] {
  // The owner re-parses the open flags; it never prints, so --json is irrelevant there.
  return args.filter((arg) => arg !== "--json")
}

function requiredValue(args: string[], name: string): string {
  const index = args.indexOf(name)
  const inline = args.find((arg) => arg.startsWith(`${name}=`))
  const value = inline ? inline.slice(name.length + 1) : index >= 0 ? args[index + 1] : undefined
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

function durationMs(value: string, name: string): number {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/)
  if (!match) throw new Error(`${name} must be a duration like 500ms, 30s, 5m, or 1h`)
  const amount = Number.parseFloat(match[1])
  const ms = amount * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"]
  if (ms <= 0) throw new Error(`${name} must be positive`)
  return Math.round(ms)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function serializeError(error: unknown): { name: string; message: string; code?: string } {
  if (error instanceof Error) return stripUndefined({ name: error.name, message: error.message, code: (error as Error & { code?: string }).code })
  return { name: "Error", message: String(error) }
}
