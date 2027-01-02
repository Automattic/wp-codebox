import { spawn } from "node:child_process"
import { randomBytes, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto"
import { closeSync, openSync, readFileSync } from "node:fs"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import { dirname, join, resolve } from "node:path"
import { defaultRunRegistryDirectory, trustedBrowserSessionOrigin, type BrowserInteractionStep } from "@automattic/wp-codebox-core"
import { stripUndefined } from "@automattic/wp-codebox-core/internals"
import type { BrowserSession, BrowserSessionCaptureKind, BrowserSessionCloseResult, BrowserSessionInfo } from "@automattic/wp-codebox-playground"

import type { AppServerRecord, ServeOptions } from "./browser-session-app-server.js"

type CloseResult = BrowserSessionCloseResult & { server?: AppServerRecord }
type BrowserSessionVideoOptions = NonNullable<import("@automattic/wp-codebox-playground").BrowserSessionOpenOptions["video"]>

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
  close?: CloseResult
  server?: AppServerRecord
  error?: { name: string; message: string; code?: string }
  actCommand: string[]
  observeCommand: string[]
  closeCommand: string[]
  /** `browser-session network` command; absent on records written before it existed. */
  networkCommand?: string[]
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
  denyApiRequest: boolean
  readOnly: boolean
  requestRules?: string
  browserArgs: string[]
  stepsFile?: string
  cursor?: boolean
  video?: BrowserSessionVideoOptions
  capture?: BrowserSessionCaptureKind[]
  initiatorIgnore?: string[]
  phpProfileDirectories?: string[]
  siteCertificate?: string
  captureFailedBodies: boolean
  captureBodyUrls: string[]
  serve?: ServeOptions
}

interface LookupOptions {
  json: boolean
  sessionId?: string
  sessionFile?: string
  registryDirectory?: string
  stepsJson?: string
  stepsFile?: string
  screenshot: boolean
  navigateHosts?: string[]
  allowHosts?: string[]
  since?: number
  urlContains?: string
  failedOnly: boolean
  limit?: number
}

const READY_TIMEOUT_MS = 10 * 60_000
const REQUEST_TIMEOUT_MS = 5 * 60_000
const MAX_REQUEST_BYTES = 1024 * 1024

type PlaygroundModule = typeof import("@automattic/wp-codebox-playground")

/**
 * Only `open`, `serve`, and `take` load the browser runtime. The other
 * commands talk to the session owner over HTTP.
 */
function loadPlayground(): Promise<PlaygroundModule> {
  return import("@automattic/wp-codebox-playground")
}

/** `browser-session describe`: what a session can do, for a product that builds its own tool from it. */
export async function runBrowserSessionDescribeCommand(args: string[]): Promise<number> {
  const unknown = args.find((arg) => arg !== "--json")
  if (unknown) throw new Error(`Unknown option: ${unknown}`)
  const { browserSessionContract } = await loadPlayground()
  process.stdout.write(`${JSON.stringify(browserSessionContract(), null, 2)}\n`)
  return 0
}

/** `browser-session open`: starts a detached session owner and returns once the session is open. */
export async function runBrowserSessionOpenCommand(args: string[]): Promise<number> {
  const playground = await loadPlayground()
  const options = parseOpenOptions(args, playground)
  validateTargetOptions(options, "open")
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
    ...(options.capture?.includes("network") ? { networkCommand: ["wp-codebox", "browser-session", "network", ...lookup, "--since", "<seq>"] } : {}),
    closeCommand: ["wp-codebox", "browser-session", "close", ...lookup],
  })

  const executable = process.argv[1]
  if (!executable) throw new Error("Unable to resolve the wp-codebox CLI entrypoint for the browser session owner")
  const logFile = join(dirname(sessionFile), `${sessionId}.log`)
  const logFd = openSync(logFile, "a")
  const child = spawn(process.execPath, [...process.execArgv, executable, "browser-session", "serve", "--session-file", sessionFile, ...args], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  })
  closeSync(logFd)
  child.unref()

  const record = await waitForOpen(sessionFile, child.pid, READY_TIMEOUT_MS + (options.serve?.readyTimeoutMs ?? 0))
  printRecord(record, options.json)
  return record.status === "open" ? 0 : 1
}

function sessionOptions(options: OpenOptions, artifactsDirectory: string, sessionId: string) {
  const browserArgs = [
    ...options.browserArgs,
    ...(options.allowInput ? ["allow-input=true"] : []),
    ...(options.allowMutation ? ["allow-mutation=true"] : []),
    ...(options.allowEvaluate ? ["allow-evaluate=true"] : []),
    ...(options.denyApiRequest ? ["deny-api-request=true"] : []),
  ]
  return {
    artifactsDirectory,
    args: browserArgs,
    cursor: options.cursor,
    sessionId,
    interactive: !options.readOnly,
    ...(options.requestRules ? { requestRules: options.requestRules } : {}),
    idleTtlMs: options.idleTtlMs,
    maxLifetimeMs: options.maxLifetimeMs,
    ...(options.video ? { video: options.video } : {}),
    ...(options.capture ? { capture: options.capture } : {}),
    ...(options.initiatorIgnore ? { initiatorIgnore: options.initiatorIgnore } : {}),
    ...(options.phpProfileDirectories ? { phpProfileDirectories: options.phpProfileDirectories } : {}),
    ...(options.siteCertificate ? { siteCertificate: options.siteCertificate } : {}),
    ...(options.captureFailedBodies || options.captureBodyUrls.length > 0 ? { captureBodies: { failed: options.captureFailedBodies, urlPatterns: options.captureBodyUrls } } : {}),
    ...(options.url ? { startUrl: options.url } : {}),
    ...(options.serve || options.video || options.capture ? { ownerManagedLifecycle: true } : {}),
  }
}

async function playgroundOptions(options: OpenOptions) {
  return {
    wp: options.wp,
    php: options.php,
    blueprint: options.blueprintFile ? JSON.parse(await readFile(resolve(options.blueprintFile), "utf8")) as Record<string, unknown> : undefined,
  }
}

export async function runBrowserSessionTakeCommand(args: string[]): Promise<number> {
  const playground = await loadPlayground()
  const options = parseOpenOptions(args, playground, "take")
  validateTargetOptions(options, "take")
  if (!options.video) throw new Error("browser-session take requires --capture video")
  if (!options.stepsFile) throw new Error("browser-session take requires --steps-file <path>")
  const steps: unknown = JSON.parse(await readFile(resolve(options.stepsFile), "utf8"))
  // The runtime repeats the cap check for callers that don't go through the CLI.
  const assertSteps: (steps: unknown) => void = playground.assertBrowserSessionTakeSteps
  assertSteps(steps)
  const sessionId = options.sessionId ?? `bs_${randomUUID().replaceAll("-", "")}`
  const registry = resolve(options.registryDirectory ?? defaultRunRegistryDirectory(options.artifactsDirectory))
  const root = resolve(options.artifactsDirectory ?? join(dirname(registry), "browser-sessions", sessionId))
  const common = sessionOptions(options, root, sessionId)
  const shutdown = new AbortController()
  const app = options.serve ? await (await import("./browser-session-app-server.js")).startAppServer(options.serve, root, shutdown.signal) : undefined
  const interrupt = () => shutdown.abort()
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  try {
    await app?.waitUntilReady()
    void app?.exited.then(() => shutdown.abort(new Error("App server exited during the take")))
    shutdown.signal.throwIfAborted()
    const lifecycle = { ...common, signal: shutdown.signal }
    const result = options.siteUrl
      ? await playground.runBrowserSessionTake({ ...lifecycle, target: playground.existingSiteBrowserTarget(options.siteUrl) }, steps)
      : await playground.runPlaygroundBrowserSessionTake({ ...lifecycle, ...await playgroundOptions(options) }, steps)
    await app?.stop()
    printJsonOrHuman({ ...result, ...(app ? { server: app.snapshot() } : {}) }, options.json)
    return result.take.error !== undefined || result.video?.error ? 1 : 0
  } finally {
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
    await app?.stop()
  }
}

function validateTargetOptions(options: OpenOptions, command: "open" | "take") {
  if (!options.siteUrl === !options.playground) throw new Error(`browser-session ${command} requires exactly one target: --site-url <url> or --playground`)
  if (options.sessionId && !/^[A-Za-z0-9_-]{1,64}$/.test(options.sessionId)) throw new Error("--session-id must be 1-64 letters, digits, '-' or '_'")
}

/** Internal: the detached owner process that holds the browser context. */
export async function runBrowserSessionServeCommand(args: string[]): Promise<number> {
  if (args[0] !== "--session-file" || !args[1]) throw new Error("Missing --session-file")
  const sessionFile = resolve(args[1])
  const shutdown = new AbortController()
  let app: Awaited<ReturnType<typeof import("./browser-session-app-server.js").startAppServer>> | undefined
  let session: BrowserSession | undefined
  let control: ReturnType<typeof createServer> | undefined
  let closed!: () => void
  const closedPromise = new Promise<void>((resolveClosed) => { closed = resolveClosed })
  // Only the owner writes lifecycle transitions. Serialize them so a close
  // racing with control-server startup is always the last transition.
  let pendingWrite: Promise<unknown> = Promise.resolve()
  const save = (update: Partial<BrowserSessionRecord>) => {
    const next = pendingWrite.then(() => updateRecord(sessionFile, update))
    pendingWrite = next.catch(() => undefined)
    return next
  }
  const closeResult = (result: BrowserSessionCloseResult): CloseResult => app ? { ...result, server: app.snapshot() } : result
  let openedSession = false
  const onClose = async (result: BrowserSessionCloseResult) => {
    // If startup failed, the catch block records the error and stops the app.
    if (!openedSession) return
    try {
      await app?.stop()
      const close = closeResult(result)
      await save({ status: "closed", close, ...(close.server ? { server: close.server } : {}), endpoint: undefined, token: undefined })
    } finally {
      closed()
    }
  }
  const stopOnSignal = () => {
    shutdown.abort(Object.assign(new Error("Browser session owner received a shutdown signal."), { code: "browser-session-shutdown" }))
    void app?.stop().catch(() => undefined)
    void session?.close().catch(() => undefined)
  }
  process.on("SIGTERM", stopOnSignal)
  process.on("SIGINT", stopOnSignal)
  try {
    const record = await save({ pid: process.pid })
    const playground = await loadPlayground()
    const options = parseOpenOptions(args.slice(2), playground)
    if (options.serve) {
      // Loaded only for --serve-command so other browser-session commands stay lazy.
      const { startAppServer } = await import("./browser-session-app-server.js")
      app = await startAppServer(options.serve, record.artifactsDirectory, shutdown.signal)
      await save({ server: app.snapshot() })
      await app.waitUntilReady()
      await save({ server: app.snapshot() })
    }
    shutdown.signal.throwIfAborted()
    const common = { ...sessionOptions(options, record.artifactsDirectory, record.sessionId), onClose }
    const activeSession = session = options.siteUrl
      ? await playground.openBrowserSession({ ...common, target: playground.existingSiteBrowserTarget(options.siteUrl) })
      : await playground.openPlaygroundBrowserSession({ ...common, ...await playgroundOptions(options) })
    const token = randomBytes(32).toString("hex")
    const server = control = createServer((req, res) => void handleRequest(activeSession, token, req, res, closeResult))
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => resolveListen())
    })
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    await app?.checkRunning()
    shutdown.signal.throwIfAborted()
    const info = session.info()
    if (info.status === "closed") throw new Error(`Browser session closed during startup (${info.close_reason}).`)
    openedSession = true
    const opened = save({ status: "open", endpoint: `http://127.0.0.1:${port}`, token, info })
    // A server exit after open makes the session unusable. Close the browser
    // and clean up the remaining group just like any other session failure.
    void app?.exited.then(() => activeSession.close("error")).catch(() => undefined)
    await opened
    await closedPromise
    return 0
  } catch (error) {
    // Browser startup can also fail because the app exited after readiness.
    let failure = error
    if (app && !shutdown.signal.aborted) {
      await app.checkRunning().catch((appError: unknown) => { failure = appError })
    }
    await app?.stop()
    await session?.close("error").catch(() => undefined)
    await save({ status: "failed", error: serializeError(failure), ...(app ? { server: app.snapshot() } : {}), endpoint: undefined, token: undefined })
    return 1
  } finally {
    await app?.stop()
    const server = control
    if (server?.listening) await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    process.off("SIGTERM", stopOnSignal)
    process.off("SIGINT", stopOnSignal)
  }
}

export async function runBrowserSessionActCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args, true)
  const steps = await stepsFromOptions(options)
  if (!steps) throw new Error("browser-session act requires --steps-json <json> or --steps-file <path>")
  return await callSession(options, "/act", { steps, screenshot: options.screenshot, navigateHosts: options.navigateHosts, allowHosts: options.allowHosts })
}

export async function runBrowserSessionStepsCommand(args: string[]): Promise<number> {
  return await callSession(parseLookupOptions(args), "/steps", {})
}

export async function runBrowserSessionObserveCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args, true)
  return await callSession(options, "/act", { steps: [], screenshot: options.screenshot, navigateHosts: options.navigateHosts, allowHosts: options.allowHosts })
}

/**
 * `browser-session network`: network records captured so far, after a `seq`
 * cursor. Open sessions answer live from the owner; closed sessions read the
 * `network.jsonl` artifact written at close.
 */
export async function runBrowserSessionNetworkCommand(args: string[]): Promise<number> {
  const options = parseLookupOptions(args)
  const query = stripUndefined({ since: options.since, url_contains: options.urlContains, failed_only: options.failedOnly || undefined, limit: options.limit })
  const record = await readRecord(await resolveSessionFile(options))
  if (record.status === "open" && record.endpoint && record.token) return await callSession(options, "/network", query)
  const networkFile = record.close?.files.network
  if (record.status !== "closed" || !networkFile) {
    const message = record.status === "closed"
      ? `Browser session ${record.sessionId} did not capture network records (open with --capture network).`
      : `Browser session ${record.sessionId} is ${record.status}.`
    printFailure(options.json, message, record.status === "closed" ? "browser-session-network-not-captured" : "browser-session-closed", record.close ?? record.error)
    return 1
  }
  // Only the closed-session read needs the shared filter; live reads stay lazy.
  const { browserSessionNetworkLogPage, BROWSER_SESSION_NETWORK_LOG_SCHEMA } = await loadPlayground()
  const lines = (await readFile(join(record.artifactsDirectory, networkFile), "utf8")).split("\n").filter((line) => line.trim())
  const page = browserSessionNetworkLogPage(lines.map((line) => JSON.parse(line)), { since: options.since, urlContains: options.urlContains, failedOnly: options.failedOnly, limit: options.limit })
  printJsonOrHuman({ schema: BROWSER_SESSION_NETWORK_LOG_SCHEMA, session_id: record.sessionId, status: "closed", ...page }, options.json)
  return 0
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
    return record.status === "closed" && !record.close?.video?.error ? 0 : 1
  }
  return await callSession(options, "/close", {})
}

async function callSession(options: LookupOptions, path: "/act" | "/close" | "/network" | "/steps", body: Record<string, unknown>): Promise<number> {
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
  const result = response.body as { ok?: boolean; video?: CloseResult["video"] }
  return result.ok === false || result.video?.error ? 1 : 0
}

async function handleRequest(session: BrowserSession, token: string, req: IncomingMessage, res: ServerResponse, closeResult: (result: BrowserSessionCloseResult) => CloseResult): Promise<void> {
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
      send(200, await session.act(body.steps as BrowserInteractionStep[], {
        screenshot: body.screenshot === true,
        navigateHosts: body.navigateHosts as string[] | undefined,
        allowHosts: body.allowHosts as string[] | undefined,
      }))
      return
    }
    if (req.url === "/network") {
      send(200, session.network(networkQuery(body)))
      return
    }
    if (req.url === "/steps") {
      send(200, { replay_steps: session.replaySteps() })
      return
    }
    if (req.url === "/info") {
      send(200, session.info())
      return
    }
    if (req.url === "/close") {
      send(200, closeResult(await session.close()))
      return
    }
    send(404, { error: { message: "not found", code: "not-found" } })
  } catch (error) {
    const serialized = error as { message?: string; code?: string; diagnostic?: unknown }
    send(serialized.code === "browser-session-step-refused" ? 403 : 409, { error: stripUndefined({ message: serialized.message ?? String(error), code: serialized.code, diagnostic: serialized.diagnostic }) })
  }
}

function networkQuery(body: Record<string, unknown>): Parameters<BrowserSession["network"]>[0] {
  return stripUndefined({
    since: typeof body.since === "number" ? body.since : undefined,
    urlContains: typeof body.url_contains === "string" ? body.url_contains : undefined,
    failedOnly: body.failed_only === true ? true : undefined,
    limit: typeof body.limit === "number" ? body.limit : undefined,
  })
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

async function waitForOpen(sessionFile: string, pid: number | undefined, timeoutMs: number): Promise<BrowserSessionRecord> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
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
  if (record.error) console.log(`Error${record.server && record.error.code ? ` (${record.error.code})` : ""}: ${record.error.message}`)
  if (record.server) console.log(`Server: ${JSON.stringify(record.server)}`)
  console.log(`Act command: ${record.actCommand.join(" ")}`)
  console.log(`Close command: ${record.closeCommand.join(" ")}`)
}

function printJsonOrHuman(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
    return
  }
  const record = value as Record<string, unknown>
  for (const key of ["session_id", "sessionId", "status", "reason", "url", "title", "error", "server", "network_policy"]) {
    if (record[key] !== undefined) console.log(`${key}: ${typeof record[key] === "string" ? record[key] : JSON.stringify(record[key])}`)
  }
  const initiatorIgnore = (record.info as BrowserSessionInfo | undefined)?.initiator_ignore
  if (initiatorIgnore?.length) console.log(`initiator_ignore: ${JSON.stringify(initiatorIgnore)}`)
  const video = record.video ?? (record.close as CloseResult | undefined)?.video
  if (video) console.log(`video: ${JSON.stringify(video)}`)
  if (record.take) console.log(`take: ${JSON.stringify(record.take)}`)
  if (record.replay_steps) console.log(JSON.stringify(record.replay_steps, null, 2))
  const files = (record.files ?? (record.close as CloseResult | undefined)?.files) as CloseResult["files"] | undefined
  for (const key of ["network", "waterfall", "performance", "cpu_profile", "cpu_profile_summary", "request_initiators", "php_profile"] as const) {
    if (files?.[key]) console.log(`${key}: ${files[key]}`)
  }
  if (typeof record.text === "string") console.log(`\n${record.text}`)
  if (Array.isArray(record.records)) {
    for (const entry of record.records as Array<{ seq?: number; method?: string; status?: number; envelopeStatus?: number; type?: string; url?: string }>) {
      console.log(`${entry.seq ?? "-"} ${entry.method ?? ""} ${entry.status ?? entry.type ?? ""}${entry.envelopeStatus !== undefined ? ` (envelope ${entry.envelopeStatus})` : ""} ${entry.url ?? ""}`)
    }
    console.log(`next_seq: ${String(record.next_seq)}${record.truncated ? " (more records available)" : ""}`)
  }
}

function printFailure(json: boolean, message: string, code: string, details?: unknown): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: "wp-codebox/cli-failure/v1", success: false, status: "error", command: "browser-session", error: { name: "Error", message }, diagnostics: [stripUndefined({ code, message, details })] }, null, 2)}\n`)
    return
  }
  console.error(message)
}

export function parseOpenOptions(input: string[], defaults: Pick<PlaygroundModule, "BROWSER_SESSION_DEFAULT_IDLE_TTL_MS" | "BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS" | "browserSessionOptionFlags" | "BROWSER_SESSION_CAPTURES" | "assertPhpProfileDirectory" | "compileBrowserBodyUrlPattern" | "parseBrowserVideoSize">, command: "open" | "take" = "open"): OpenOptions {
  const options: OpenOptions = { json: false, playground: false, idleTtlMs: defaults.BROWSER_SESSION_DEFAULT_IDLE_TTL_MS, maxLifetimeMs: defaults.BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS, allowInput: false, allowMutation: false, allowEvaluate: false, denyApiRequest: false, readOnly: false, captureFailedBodies: false, captureBodyUrls: [], browserArgs: [] }
  const args = [...input]
  const serve: Partial<ServeOptions> = {}
  const video: BrowserSessionVideoOptions = {}
  const captures = new Set<BrowserSessionCaptureKind | "video">()
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    const flag = { "--json": "json", "--cursor": "cursor", "--playground": "playground", "--allow-input": "allowInput", "--allow-mutation": "allowMutation", "--allow-evaluate": "allowEvaluate", "--deny-api-request": "denyApiRequest", "--read-only": "readOnly", "--capture-failed-bodies": "captureFailedBodies" }[arg] as keyof OpenOptions | undefined
    if (flag) {
      (options as unknown as Record<string, boolean>)[flag] = true
      continue
    }
    const [name, inlineValue] = splitFlag(arg)
    const value = inlineValue ?? args[++index]
    if (!name.startsWith("--") || value === undefined) throw new Error(`Invalid argument: ${arg}`)
    switch (name) {
      case "--site-url": options.siteUrl = value; break
      case "--serve-command": serve.argv = parseServeArgv(value); break
      case "--serve-ready-url": serve.readyUrl = value; break
      case "--serve-ready-timeout-ms": {
        const timeout = Number(value)
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(timeout) || timeout <= 0) throw new Error(`${name} must be a positive integer in milliseconds`)
        serve.readyTimeoutMs = timeout
        break
      }
      case "--serve-cwd": serve.cwd = resolve(value); break
      case "--serve-env": {
        const separator = value.indexOf("=")
        if (separator <= 0 || value.includes("\0")) throw new Error(`${name} must be KEY=VALUE`)
        serve.env ??= Object.create(null) as Record<string, string>
        serve.env[value.slice(0, separator)] = value.slice(separator + 1)
        break
      }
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
      case "--capture":
        for (const token of value.split(",")) {
          const capture = defaults.BROWSER_SESSION_CAPTURES.find((supported) => supported === token.trim())
          if (!capture) throw new Error(`browser-session --capture supports ${defaults.BROWSER_SESSION_CAPTURES.join(", ")}; got ${JSON.stringify(token.trim())}`)
          captures.add(capture)
        }
        break
      case "--initiator-ignore": {
        const patterns = value.split(",").map((pattern) => pattern.trim()).filter(Boolean)
        if (patterns.length) (options.initiatorIgnore ??= []).push(...patterns)
        break
      }
      case "--php-profile-dir":
        defaults.assertPhpProfileDirectory(value)
        ;(options.phpProfileDirectories ??= []).push(value)
        break
      case "--options-json": args.splice(index + 1, 0, ...defaults.browserSessionOptionFlags(value)); break
      case "--site-certificate":
        options.siteCertificate = new X509Certificate(readFileSync(resolve(value))).toString()
        break
      case "--capture-body-url":
        defaults.compileBrowserBodyUrlPattern(value)
        options.captureBodyUrls.push(value)
        break
      case "--steps-file":
        if (command !== "take") throw new Error(`Unknown option: ${name}`)
        options.stepsFile = value
        break
      case "--video-format":
        if (value !== "webm" && value !== "mp4") throw new Error("--video-format must be webm or mp4")
        video.format = value
        break
      case "--video-size":
        video.size = defaults.parseBrowserVideoSize(value, "browser-session")
        if (!video.size) throw new Error("--video-size must be <width>x<height>")
        break
      case "--video-max-duration":
        video.maxDurationMs = durationMs(value, name)
        if (video.maxDurationMs < 1 || video.maxDurationMs > 2_147_483_647) throw new Error(`${name} must be between 1 and 2147483647 milliseconds`)
        break
      case "--video-max-bytes":
        video.maxBytes = Number(value)
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(video.maxBytes) || video.maxBytes <= 0) throw new Error(`${name} must be a positive integer`)
        break
      case "--arg":
        if (!/^[a-z][a-z0-9-]*=/.test(value)) throw new Error(`--arg must be key=value (browser-actions arg), got: ${value}`)
        if (/^(site-url|allow-input|allow-mutation|allow-evaluate|deny-api-request|request-rules)=/.test(value)) throw new Error(`--arg ${value.split("=", 1)[0]} is set with its own flag`)
        options.browserArgs.push(value)
        break
      default: throw new Error(`Unknown option: ${name}`)
    }
  }
  if (captures.delete("video")) options.video = video
  else if (options.cursor) throw new Error("--cursor requires --capture video")
  else if (Object.keys(video).length > 0) throw new Error("--video-* options require --capture video")
  const diagnostics = [...captures].filter((capture) => capture !== "video")
  if (diagnostics.length > 0) options.capture = diagnostics
  if (captures.has("php-profile") !== Boolean(options.phpProfileDirectories)) throw new Error("--capture php-profile and --php-profile-dir require each other")
  if ((options.captureFailedBodies || options.captureBodyUrls.length > 0) && !captures.has("network")) throw new Error("--capture-failed-bodies and --capture-body-url require --capture network")
  if (options.siteCertificate && !options.siteUrl?.startsWith("https:")) throw new Error("--site-certificate requires an https --site-url")
  if (Object.keys(serve).length > 0) {
    if (!options.siteUrl) throw new Error("--serve-* options require --site-url")
    requireLoopbackUrl(options.siteUrl, "--site-url")
    const readyUrl = serve.readyUrl ?? options.siteUrl
    requireLoopbackUrl(readyUrl, "--serve-ready-url")
    if (!serve.argv) throw new Error("--serve-* options require --serve-command")
    if (process.platform === "win32") throw new Error("--serve-command requires Unix process group support")
    options.serve = { argv: serve.argv, readyUrl, readyTimeoutMs: serve.readyTimeoutMs ?? 60_000, cwd: serve.cwd, env: serve.env ?? {} }
  }
  return options
}

function parseServeArgv(value: string): ServeOptions["argv"] {
  let argv: unknown
  try { argv = JSON.parse(value) } catch { /* Report the same usage error for invalid JSON. */ }
  if (!Array.isArray(argv) || !argv[0] || argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("--serve-command must be a JSON array of strings with a non-empty executable")
  }
  return argv as ServeOptions["argv"]
}

function requireLoopbackUrl(input: string, flag: string): void {
  try {
    const url = new URL(input)
    if (trustedBrowserSessionOrigin(url).loopback && !url.username && !url.password) return
  } catch { /* Report the flag-specific usage error below. */ }
  throw new Error(`${flag} must be a loopback HTTP(S) URL without credentials when using --serve-*`)
}

function parseLookupOptions(args: string[], allowScopeExtension = false): LookupOptions {
  const options: LookupOptions = { json: false, screenshot: false, failedOnly: false }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--json") { options.json = true; continue }
    if (arg === "--screenshot") { options.screenshot = true; continue }
    if (arg === "--failed-only") { options.failedOnly = true; continue }
    const [name, inlineValue] = splitFlag(arg)
    const value = inlineValue ?? args[++index]
    if (!name.startsWith("--") || value === undefined) throw new Error(`Invalid argument: ${arg}`)
    switch (name) {
      case "--session-id": options.sessionId = value; break
      case "--session-file": options.sessionFile = value; break
      case "--registry":
      case "--run-registry": options.registryDirectory = value; break
      case "--artifacts": options.registryDirectory ??= defaultRunRegistryDirectory(value); break
      case "--navigate-host":
      case "--allow-host": {
        if (!allowScopeExtension) throw new Error(`Unknown option: ${name}`)
        const key = name === "--navigate-host" ? "navigateHosts" : "allowHosts"
        const hosts = options[key] ??= []
        hosts.push(value)
        break
      }
      case "--steps-json": options.stepsJson = value; break
      case "--steps-file": options.stepsFile = value; break
      case "--since": options.since = nonNegativeInteger(value, name); break
      case "--limit":
        options.limit = nonNegativeInteger(value, name)
        if (options.limit === 0) throw new Error("--limit must be a positive integer")
        break
      case "--url-contains": options.urlContains = value; break
      default: throw new Error(`Unknown option: ${name}`)
    }
  }
  return options
}

function splitFlag(arg: string): [string, string | undefined] {
  const index = arg.indexOf("=")
  return index > 0 && arg.startsWith("--") ? [arg.slice(0, index), arg.slice(index + 1)] : [arg, undefined]
}

function nonNegativeInteger(value: string, name: string): number {
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) throw new Error(`${name} must be a non-negative integer`)
  return parsed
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
