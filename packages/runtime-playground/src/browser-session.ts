import { randomUUID } from "node:crypto"
import { mkdir, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { assertRuntimeCommandAllowed, browserEnvironment, DEFAULT_WORDPRESS_VERSION, type MountSpec, redactString, validateBrowserInteractionScript, type BrowserInteractionStep, type BrowserInteractionStepKind, type HostToolDefinition, type HostToolJsonSchema, type JsonObject, type RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from "playwright"
import { BrowserArtifactSession } from "./browser-artifact-session.js"
import { BROWSER_SESSION_NETWORK_LOG_SCHEMA, BrowserSessionCapture, type BrowserSessionCaptureFiles, type BrowserSessionCaptureKind, type BrowserSessionNetworkLog, type BrowserSessionNetworkQuery, type BrowserSessionTiming } from "./browser-session-capture.js"
import type { BrowserNetworkBodyCaptureOptions } from "./browser-network-capture.js"
import { browserEnvironmentFromArgs } from "./browser-actions-runner.js"
import { launchChromiumBrowser, trustedCertificateArg } from "./browser-capture-session.js"
import { keepBrowserHttpCache } from "./browser-http-cache.js"
import { browserEnvironmentCell, createPlaywrightBrowserEnvironmentContext, orientedViewport, resolvePlaywrightBrowserEnvironment, type PlaywrightBrowserEnvironmentRuntime } from "./browser-environment-matrix.js"
import { executeBrowserInteractionStep } from "./browser-interactions.js"
import type { BrowserElementInspection } from "./browser-element-inspection.js"
import { writeSettledScreenshot } from "./browser-settled-screenshot.js"
import { browserApiRequestHostDecision, browserApiRequestNetworkRecord, type BrowserApiRequestHostDecision, type BrowserApiRequestResult } from "./browser-api-request.js"
import { browserSitePath, observeBrowserPageSnapshot, type BrowserPageInteractiveElement } from "./browser-page-observation.js"
import { browserPreviewNavigationScope, browserPreviewNetworkPolicySummary, browserPreviewReadinessError, closeBrowserAndDrainPreviewRoutes, createBrowserPreviewRouteTracker, routeBrowserPreviewContextNetwork, type BrowserPreviewNetworkPolicy, type BrowserPreviewTopology } from "./browser-preview-routing.js"
import { browserAuthRequest, browserStorageStateAuthSummary, browserStorageStateImportFromArgs, browserWordPressLoginRequest, installWordPressAdminAuthCookies, installWordPressLoginSession } from "./browser-probe-support.js"
import type { BrowserEvaluateResult, BrowserProbeAuthSummary, BrowserProbeNetworkPolicySummary } from "./browser-artifacts.js"
import { assertBrowserSiteTargetAuth, browserSiteTargetTopology, playgroundBrowserSiteTarget, type BrowserSiteAuthMode, type BrowserSiteTarget, type BrowserSiteTargetEvidence, type PlaygroundCommandRunner } from "./browser-site-target.js"
import { argValue, strictBooleanArg } from "./command-args.js"
import { BrowserRequestBlocker, type BrowserRequestBlockCount } from "./browser-request-blocks.js"
import { applyBrowserRequestRulesToRoute, browserRequestRulesFromArgs, BrowserRequestRulesEngine, loadBrowserRequestRules, parseBrowserRequestRules, type BrowserRequestRules, type BrowserRequestRulesEvidence } from "./browser-request-rules.js"
import { startPlaygroundCliServer } from "./playground-cli-runner.js"
import type { PlaygroundRunResponse } from "./playground-command-errors.js"
import { planBrowserSessionScopeExtension, type BrowserSessionHostAddition, type BrowserSessionScopeExtensionOptions } from "./browser-session-scope-extension.js"
import { BrowserSessionVideo, type BrowserSessionVideoOptions, type BrowserSessionVideoSummary } from "./browser-session-video.js"
import { browserVideoSize, type BrowserVideoOffset, type BrowserVideoSize } from "./browser-video.js"
import { BROWSER_PRESENTATION_SCREENSHOT_STYLE, BROWSER_SESSION_CURSOR, browserPresentationInitScript, type BrowserPointerPoint } from "./browser-presentation.js"

export const BROWSER_SESSION_SCHEMA = "wp-codebox/browser-session/v1" as const
export const BROWSER_SESSION_OBSERVATION_SCHEMA = "wp-codebox/browser-session-observation/v1" as const
export const BROWSER_SESSION_LEDGER_SCHEMA = "wp-codebox/browser-session-ledger/v1" as const
export const BROWSER_SESSION_NETWORK_POLICY_SCHEMA = "wp-codebox/browser-session-network-policy/v1" as const
export const BROWSER_SESSION_STEP_REFUSED_CODE = "browser-session-step-refused" as const
export const BROWSER_SESSION_CLOSED_CODE = "browser-session-closed" as const
export const BROWSER_SESSION_NETWORK_NOT_CAPTURED_CODE = "browser-session-network-not-captured" as const
export const BROWSER_SESSION_DEFAULT_EVIDENCE_DIRECTORY = "browser-session" as const
export const BROWSER_SESSION_DEFAULT_IDLE_TTL_MS = 5 * 60_000
export const BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS = 30 * 60_000
/** `act` takes one or a few steps; longer scripts belong in `wordpress.browser-actions`. */
export const BROWSER_SESSION_MAX_STEPS_PER_ACT = 10
export const BROWSER_SESSION_MAX_TAKE_STEPS = 200

const DEFAULT_STEP_TIMEOUT_MS = 30_000
const DEFAULT_MAX_SCREENSHOTS = 50
const DEFAULT_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024
const MAX_DIAGNOSTICS_PER_ACT = 50
const MAX_NAVIGATIONS_PER_ACT = 50
const MAX_DIAGNOSTIC_TEXT_CHARS = 500
const VIEWPORT = { width: 1280, height: 800 }

/**
 * Which grant a step needs. `observe` steps only read or traverse the page;
 * `interactive` steps drive input without writing form values; `input` steps
 * write values into form fields and need `allow-input` (or `allow-mutation`);
 * `mutation` steps need `allow-mutation`; `evaluate` keeps its own grant.
 * `api-request` (read-only GET/HEAD through the context's cookies) is on by
 * default, also in read-only sessions, unless opened with `deny-api-request`.
 * Steps that need host bridges or batch capture are not session verbs.
 *
 * Writing a field is client-side. Whether a submitted form reaches the site is
 * the network's call: without `allow-mutation` non-GET requests never leave the
 * browser, so `allow-input` alone cannot change site state.
 */
export type BrowserSessionStepClass = "observe" | "interactive" | "input" | "mutation" | "evaluate" | "api-request" | "unsupported"
export type BrowserSessionGrant = "interactive" | "allow-input" | "allow-mutation" | "allow-evaluate" | "allow-api-request"

const STEP_CLASSES: Record<BrowserInteractionStepKind, BrowserSessionStepClass> = {
  navigate: "observe",
  back: "observe",
  forward: "observe",
  reload: "observe",
  waitFor: "observe",
  pause: "observe",
  expect: "observe",
  inspect: "observe",
  screenshot: "observe",
  click: "interactive",
  hover: "interactive",
  press: "interactive",
  scroll: "interactive",
  annotate: "interactive",
  fill: "input",
  type: "input",
  select: "input",
  drag: "mutation",
  evaluate: "evaluate",
  apiRequest: "api-request",
  assertObservation: "unsupported",
  capture: "unsupported",
  callTool: "unsupported",
  // Blocking only aborts requests, so it can never write; like navigation it needs no grant.
  blockRequests: "observe",
  unblockRequests: "observe",
}

export function browserSessionStepClass(kind: BrowserInteractionStepKind): BrowserSessionStepClass {
  return STEP_CLASSES[kind] ?? "unsupported"
}

export interface BrowserSessionGrants {
  interactive: boolean
  /** fill/type/select. Implied by `mutation`. */
  input: boolean
  mutation: boolean
  evaluate: boolean
  /** Read-only `apiRequest` steps. On by default; `deny-api-request` turns it off. */
  apiRequest: boolean
}

export interface BrowserSessionOpenOptions {
  target: BrowserSiteTarget
  /** Artifact root. Evidence and screenshots are written below it. */
  artifactsDirectory: string
  /** Artifact-relative directory for the ledger, replay steps, and network summary. */
  evidenceDirectory?: string
  /** Artifact-relative screenshot directory. Defaults to `<evidenceDirectory>/screenshots`. */
  screenshotDirectory?: string
  /** Screenshot file prefix; files are named `<prefix>-NNN.png`. */
  screenshotPrefix?: string
  maxScreenshots?: number
  /** Opt into recording the primary page until close or a video limit is reached. */
  video?: BrowserSessionVideoOptions
  /** Fixed presentation overlay, visible only in the recording. Requires video. */
  cursor?: boolean
  /** Opt into session diagnostics, separate from the video options. */
  capture?: readonly BrowserSessionCaptureKind[]
  /** Module or script URL substrings to skip when choosing a request initiator label. */
  initiatorIgnore?: readonly string[]
  /**
   * Must-use plugin directories of the local WordPress sites to profile; required by the `php-profile` capture. Each is
   * an absolute path whose last segment may be `*`. A directory may appear after the session opens.
   */
  phpProfileDirectories?: readonly string[]
  /**
   * PEM certificate the site serves, for a local site whose certificate the machine does not trust. Only this
   * certificate is accepted; every other host's is still checked.
   */
  siteCertificate?: string
  /**
   * Opt into bounded, redacted response body previews on network records:
   * `failed` covers xhr/fetch/document responses with status >= 400 and
   * WordPress.com `http_envelope=1` responses whose wrapped `code` is >= 400;
   * `urlPatterns` capture matching responses regardless of status. Requires
   * the `network` capture.
   */
  captureBodies?: BrowserNetworkBodyCaptureOptions
  /**
   * Browser command args shared with `wordpress.browser-actions`: auth,
   * storage-state, login-user, login-password-env, route-host, navigate-host,
   * allow-host, block-host, network-policy, viewport, device, locale, and the
   * other browser environment args. `allow-input=true`, `allow-mutation=true`
   * and `allow-evaluate=true` grant those step classes.
   */
  args?: string[]
  /** Environment used to resolve login-password-env. Defaults to process.env. */
  environment?: Record<string, string | undefined>
  /** Runtime spec for Playground PHP auth and the evaluate policy capability. */
  runtimeSpec?: RuntimeCreateSpec
  /** Site-relative path or in-scope URL opened first. Pass false to start on about:blank. */
  startUrl?: string | false
  /** Grants click/hover/press/scroll/annotate. Defaults to true. */
  interactive?: boolean
  /** Grants fill/type/select with the network still read-only. Defaults to `allow-input` in args, else false. Implied by allowMutation. */
  allowInput?: boolean
  /** Grants fill/type/select/drag and non-GET requests (narrowed by requestRules). Defaults to `allow-mutation` in args, else false. */
  allowMutation?: boolean
  /** Grants evaluate. Defaults to `allow-evaluate` in args, else false. */
  allowEvaluate?: boolean
  /** Disables `apiRequest` steps. Defaults to `deny-api-request` in args, else false. */
  denyApiRequest?: boolean
  /**
   * `wp-codebox/browser-request-rules/v1` rules (parsed object, or a path /
   * `@path` / inline JSON reference). Defaults to `request-rules` in args. Rules
   * only narrow `allow-mutation`: without it non-safe requests stay blocked.
   */
  requestRules?: BrowserRequestRules | string
  /** Programmatic storage state, for callers that mint fixture credentials themselves. */
  storageState?: Exclude<BrowserContextOptions["storageState"], string | undefined>
  /** Closes the session after this long without an act/observe. */
  idleTtlMs?: number
  /** Closes the session this long after open regardless of activity. */
  maxLifetimeMs?: number
  stepTimeoutMs?: number
  /** Shared browser owned by the caller. The session only closes its own context. */
  browser?: Browser
  launchBrowser?: () => Promise<Browser>
  sessionId?: string
  /** Runs after evidence is written; awaited before close() resolves. */
  onClose?: (result: BrowserSessionCloseResult) => void | Promise<void>
  /** The detached owner handles signals and must be notified if the browser dies. */
  ownerManagedLifecycle?: boolean
}

export interface BrowserSessionActOptions extends BrowserSessionScopeExtensionOptions {
  /** Capture a viewport screenshot artifact after the steps. */
  screenshot?: boolean
}

export interface BrowserSessionStepResult {
  index: number
  kind: BrowserInteractionStepKind
  status: "passed" | "failed"
  duration_ms: number
  videoOffsetMs?: BrowserVideoOffset
  screenshot?: string
  assertion?: { passed: boolean }
  /** Structured step output: a redacted API response, a bounded evaluate result or an inspected element. */
  output?: BrowserApiRequestResult | BrowserEvaluateResult | BrowserElementInspection
  error?: string
}

export interface BrowserSessionScreenshot {
  artifact_path: string
  bytes: number
  content_type: "image/png"
  /** False when the page was still moving, such as a spinner, after waiting for it to stop. */
  settled: boolean
}

export interface BrowserSessionNavigation {
  /** Milliseconds since the act started. */
  at_ms: number
  url: string
  /** Site-relative path on the target origin, with the same redaction as `url`. */
  path?: string
  /** Best effort: a commit without a matching document request is treated as same-document. */
  same_document: boolean
}

export interface BrowserSessionObservation {
  schema: typeof BROWSER_SESSION_OBSERVATION_SCHEMA
  session_id: string
  sequence: number
  ok: boolean
  url: string
  /** Site-relative path when the page is on the target origin. */
  path?: string
  status: number | null
  title: string
  text: string
  text_truncated: boolean
  outline: Array<{ level: number; text: string }>
  interactive: BrowserPageInteractiveElement[]
  steps: BrowserSessionStepResult[]
  network_policy?: { added: BrowserSessionHostAddition[] }
  navigations?: BrowserSessionNavigation[]
  /** When true, only the first 49 and the final navigation are reported. */
  navigations_truncated?: true
  console_errors: Array<{ text: string; url?: string }>
  page_errors: Array<{ message: string }>
  /**
   * `request_rule` names the request rule that blocked the request, and
   * `blocked_pattern` the `blockRequests` / `navigate.block` pattern that aborted
   * it; those entries are kept when the per-act limit drops others.
   */
  failed_requests: Array<{ url: string; method: string; resource_type: string; status?: number; failure?: string; request_rule?: string; blocked_pattern?: string }>
  /**
   * Requests a `fulfill` request rule answered with its canned response: the page
   * got that response, and the request never reached the server.
   */
  fulfilled_requests: Array<{ url: string; method: string; resource_type: string; status: number; request_rule: string }>
  timing?: BrowserSessionTiming
  screenshot?: BrowserSessionScreenshot
  screenshot_error?: string
  error?: string
}

export interface BrowserSessionLedgerEntry {
  sequence: number
  started_at: string
  finished_at: string
  status: "ok" | "failed" | "refused"
  steps: BrowserInteractionStep[]
  results: BrowserSessionStepResult[]
  navigations?: BrowserSessionNavigation[]
  navigations_truncated?: true
  url?: string
  screenshot?: string
  refusal?: BrowserSessionRefusal
}

export interface BrowserSessionRefusal {
  code: typeof BROWSER_SESSION_STEP_REFUSED_CODE
  step_index: number
  kind: string
  requires: BrowserSessionGrant | "supported-step" | "navigation-scope" | "valid-step" | "api-request-host" | "scope-extension"
  message: string
}

export interface BrowserSessionInfo {
  schema: typeof BROWSER_SESSION_SCHEMA
  session_id: string
  status: "open" | "closed"
  target: BrowserSiteTargetEvidence
  grants: BrowserSessionGrants
  read_only_network: boolean
  /** Present when request rules are active. */
  request_rules?: { schema: BrowserRequestRules["schema"]; applies_to: BrowserRequestRules["applies_to"]; default: BrowserRequestRules["default"]; rules: number }
  initiator_ignore?: string[]
  opened_at: string
  idle_expires_at?: string
  max_expires_at: string
  acts: number
  url?: string
  auth?: BrowserProbeAuthSummary
  close_reason?: BrowserSessionCloseReason
}

export type BrowserSessionCloseReason = "closed" | "idle-timeout" | "max-lifetime" | "error"

export interface BrowserSessionCloseResult {
  schema: typeof BROWSER_SESSION_SCHEMA
  session_id: string
  status: "closed"
  reason: BrowserSessionCloseReason
  target: BrowserSiteTargetEvidence
  opened_at: string
  closed_at: string
  acts: number
  refused_acts: number
  files: { summary: string; ledger: string; steps: string; network_policy: string; video_timeline?: string } & BrowserSessionCaptureFiles
  screenshots: string[]
  video?: BrowserSessionVideoSummary
  /** Allowed and blocked request counts per rule id (or `default`), when request rules are active. */
  request_rules?: Record<string, { allowed: number; blocked: number }>
  errors?: string[]
}

export interface BrowserSessionNetworkPolicyEvidence {
  schema: typeof BROWSER_SESSION_NETWORK_POLICY_SCHEMA
  read_only: boolean
  navigate_hosts: string[]
  allow_hosts: string[]
  added?: BrowserSessionHostAddition[]
  blocked_methods: number
  blocked_navigations: Array<{ origin: string; reason: string }>
  /** Requests each `blockRequests` / `navigate.block` pattern aborted, when any were. */
  blocked_patterns?: BrowserRequestBlockCount[]
  /** Every request decided by the request rules, with per-rule counts. */
  request_rules?: BrowserRequestRulesEvidence
  policy: BrowserProbeNetworkPolicySummary
}

export class BrowserSessionStepRefusedError extends Error {
  readonly code = BROWSER_SESSION_STEP_REFUSED_CODE
  constructor(readonly diagnostic: BrowserSessionRefusal) {
    super(diagnostic.message)
    this.name = "BrowserSessionStepRefusedError"
  }

  toJSON(): { name: string; message: string; code: string; diagnostic: BrowserSessionRefusal } {
    return { name: this.name, message: this.message, code: this.code, diagnostic: this.diagnostic }
  }
}

export class BrowserSessionClosedError extends Error {
  readonly code = BROWSER_SESSION_CLOSED_CODE
  constructor(readonly sessionId: string, readonly reason: BrowserSessionCloseReason) {
    super(`Browser session ${sessionId} is closed (${reason}).`)
    this.name = "BrowserSessionClosedError"
  }
}

export interface BrowserSession {
  readonly id: string
  readonly target: BrowserSiteTarget
  readonly grants: BrowserSessionGrants
  /** Runs one or a few steps in the persistent page and returns what the page looks like afterwards. */
  act(steps: BrowserInteractionStep[], options?: BrowserSessionActOptions): Promise<BrowserSessionObservation>
  /** Observes the current page without acting. */
  observe(options?: BrowserSessionActOptions): Promise<BrowserSessionObservation>
  info(): BrowserSessionInfo
  /** Artifact-relative screenshot paths staged so far. */
  screenshots(): string[]
  /** Executed steps (starting with the open navigation) as a replayable `steps-json` array. */
  replaySteps(): BrowserInteractionStep[]
  /** Network records captured so far (requires the `network` capture), after a `seq` cursor. */
  network(query?: BrowserSessionNetworkQuery): BrowserSessionNetworkLog
  close(reason?: BrowserSessionCloseReason): Promise<BrowserSessionCloseResult>
}

/**
 * Opens one browser context against a site target and keeps it across calls.
 * Auth, storage state, browser environment, and navigation/network host policy
 * are applied once at open; each act reuses the same page, cookies, and history.
 */
export async function openBrowserSession(options: BrowserSessionOpenOptions): Promise<BrowserSession> {
  return startBrowserSession(options)
}

async function startBrowserSession(options: BrowserSessionOpenOptions): Promise<PlaywrightBrowserSession> {
  const session = new PlaywrightBrowserSession(options)
  try {
    await session.start()
  } catch (error) {
    await session.close("error").catch(() => undefined)
    throw error
  }
  return session
}

export type BrowserSessionTakeResult = BrowserSessionCloseResult & {
  take: { steps: number; passed: number; failed_step_index?: number; error?: string }
}

export function assertBrowserSessionTakeSteps(steps: unknown): asserts steps is BrowserInteractionStep[] {
  if (!Array.isArray(steps)) throw new Error("browser-session take requires an array of steps")
  if (steps.length > BROWSER_SESSION_MAX_TAKE_STEPS) throw new Error(`browser-session take accepts at most ${BROWSER_SESSION_MAX_TAKE_STEPS} steps`)
}

export async function runBrowserSessionTake(options: BrowserSessionOpenOptions & { signal?: AbortSignal }, steps: unknown): Promise<BrowserSessionTakeResult> {
  return runTake(options, steps, () => startBrowserSession(options))
}

async function runTake(options: Pick<BrowserSessionOpenOptions, "video"> & { signal?: AbortSignal }, steps: unknown, open: () => Promise<PlaywrightBrowserSession>): Promise<BrowserSessionTakeResult> {
  if (!options.video) throw new Error("browser-session take requires video capture")
  assertBrowserSessionTakeSteps(steps)
  options.signal?.throwIfAborted()
  const session = await open()
  const abort = () => void session.close("error").catch(() => undefined)
  options.signal?.addEventListener("abort", abort, { once: true })
  const take: BrowserSessionTakeResult["take"] = { steps: steps.length, passed: 0 }
  let close: BrowserSessionCloseResult
  try {
    options.signal?.throwIfAborted()
    for (let start = 0; start < steps.length; start += BROWSER_SESSION_MAX_STEPS_PER_ACT) {
      const observation = await session.takeChunk(steps.slice(start, start + BROWSER_SESSION_MAX_STEPS_PER_ACT))
      take.passed += observation.steps.filter(({ status }) => status === "passed").length
      if (!observation.ok) {
        take.failed_step_index = take.passed
        take.error = observation.error
        break
      }
      options.signal?.throwIfAborted()
    }
  } catch (error) {
    if (take.passed < take.steps) take.failed_step_index = take.passed
    take.error = boundedText(redactString(error instanceof Error ? error.message : String(error)))
  } finally {
    options.signal?.removeEventListener("abort", abort)
    close = await session.close()
  }
  return { ...close, take }
}

export function assertBrowserSessionDisplay(viewport: BrowserVideoSize, deviceScaleFactor: number): void {
  if (![viewport.width, viewport.height].every((side) => Number.isInteger(side) && side >= 200 && side <= 3840)) {
    throw new Error("browser-session viewport width and height must each be between 200 and 3840 pixels")
  }
  if (!Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 1 || deviceScaleFactor > 3) {
    throw new Error("browser-session device-scale-factor must be between 1 and 3")
  }
}

class PlaywrightBrowserSession implements BrowserSession {
  readonly id: string
  readonly target: BrowserSiteTarget
  readonly grants: BrowserSessionGrants
  private readonly args: string[]
  private readonly initiatorIgnore: readonly string[]
  private readonly evidenceDirectory: string
  private readonly screenshotDirectory: string
  private readonly screenshotPrefix: string
  private readonly maxScreenshots: number
  private readonly readOnlyNetwork: boolean
  private readonly idleTtlMs: number
  private readonly maxLifetimeMs: number
  private readonly stepTimeoutMs: number
  private readonly openedAtMs = Date.now()
  private readonly openedAt = new Date(this.openedAtMs).toISOString()
  private readonly topology: BrowserPreviewTopology
  private readonly routeTracker = createBrowserPreviewRouteTracker()
  private readonly ledger: BrowserSessionLedgerEntry[] = []
  private readonly staged: string[] = []
  private readonly blockedNavigations: Array<{ origin: string; reason: string }> = []
  private blockedMethods = 0
  private requestRules?: BrowserRequestRulesEngine
  private requestBlocker?: BrowserRequestBlocker
  private browser?: Browser
  private ownsBrowser = false
  private runtime?: PlaywrightBrowserEnvironmentRuntime
  private page?: Page
  private capture?: BrowserSessionCapture
  private video?: BrowserSessionVideo
  private videoStepIndex = 0
  private auth?: BrowserProbeAuthSummary
  private startUrl?: string
  private lastDocumentStatus: number | null = null
  private readonly hostAdditions: BrowserSessionHostAddition[] = []
  private sequence = 0
  private queue: Promise<unknown> = Promise.resolve()
  private idleTimer?: ReturnType<typeof setTimeout>
  private lifetimeTimer?: ReturnType<typeof setTimeout>
  private idleDeadlineMs?: number
  private closeResult?: Promise<BrowserSessionCloseResult>
  private closeReason?: BrowserSessionCloseReason
  private readonly diagnostics = { console: [] as BrowserSessionObservation["console_errors"], pageErrors: [] as BrowserSessionObservation["page_errors"], requests: [] as BrowserSessionObservation["failed_requests"], fulfilled: [] as BrowserSessionObservation["fulfilled_requests"] }
  /** Requests the request rules blocked, by the rule that blocked them, so their failure entries can name it. */
  private readonly ruleBlocked = new WeakMap<Request, string>()
  /** Requests a fulfill rule answered: reported in `fulfilled_requests`, never as failures. */
  private readonly ruleFulfilled = new WeakSet<Request>()
  private recordActNavigation?: (url: string, sameDocument: boolean) => void
  /** Main-frame navigation requests still in flight; an act settles only after they finish. */
  private readonly pendingNavigations = new Set<Request>()
  /** Set when a main-frame navigation failed and Chrome has not yet committed its error page. */
  private navigationErrorPendingSince?: number

  constructor(private readonly options: BrowserSessionOpenOptions) {
    if (options.cursor && !options.video) throw new Error("browser-session cursor requires video capture (--capture video)")
    this.id = options.sessionId ?? `bs-${randomUUID()}`
    this.target = options.target
    this.args = options.args ?? []
    this.initiatorIgnore = [...(options.initiatorIgnore ?? [])]
    const interactive = options.interactive ?? true
    const mutation = options.allowMutation ?? strictBooleanArg(this.args, "allow-mutation", false)
    this.grants = {
      interactive,
      // Typing needs a page the caller may drive; a read-only session never types.
      input: interactive && (mutation || (options.allowInput ?? strictBooleanArg(this.args, "allow-input", false))),
      mutation,
      evaluate: options.allowEvaluate ?? strictBooleanArg(this.args, "allow-evaluate", false),
      apiRequest: !(options.denyApiRequest ?? strictBooleanArg(this.args, "deny-api-request", false)),
    }
    // Without allow-mutation the browser cannot write to the site: non-GET requests never leave it.
    this.readOnlyNetwork = !this.grants.mutation
    this.evidenceDirectory = trimSlashes(options.evidenceDirectory ?? BROWSER_SESSION_DEFAULT_EVIDENCE_DIRECTORY)
    this.screenshotDirectory = trimSlashes(options.screenshotDirectory ?? `${this.evidenceDirectory}/screenshots`)
    this.screenshotPrefix = options.screenshotPrefix ?? "observation"
    this.maxScreenshots = options.maxScreenshots ?? DEFAULT_MAX_SCREENSHOTS
    this.idleTtlMs = positiveMs(options.idleTtlMs, BROWSER_SESSION_DEFAULT_IDLE_TTL_MS)
    this.maxLifetimeMs = positiveMs(options.maxLifetimeMs, BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS)
    this.stepTimeoutMs = positiveMs(options.stepTimeoutMs, DEFAULT_STEP_TIMEOUT_MS)
    this.topology = browserSiteTargetTopology(this.target, this.args, options.runtimeSpec)
  }

  async start(): Promise<void> {
    const command = "browser-session"
    const rules = this.options.requestRules === undefined
      ? await browserRequestRulesFromArgs(this.args)
      : typeof this.options.requestRules === "string" ? await loadBrowserRequestRules(this.options.requestRules) : parseBrowserRequestRules(this.options.requestRules)
    if (rules) this.requestRules = new BrowserRequestRulesEngine(rules, this.grants.mutation)
    const authRequest = browserAuthRequest(this.args)
    const loginRequest = browserWordPressLoginRequest(this.args, command)
    const storageStateImport = await browserStorageStateImportFromArgs(this.args, command, this.options.artifactsDirectory)
    const authSources = [authRequest, loginRequest, storageStateImport, this.options.storageState].filter(Boolean).length
    if (authSources > 1) throw new Error(`${command} supports one browser authentication source at a time`)
    const authMode: BrowserSiteAuthMode | undefined = authRequest ? "wordpress-admin" : loginRequest ? "wordpress-login" : storageStateImport ? "storage-state" : undefined
    assertBrowserSiteTargetAuth(command, this.target, authMode)
    const readinessError = browserPreviewReadinessError(this.topology.preview)
    if (readinessError) throw readinessError

    const deviceScaleArg = argValue(this.args, "device-scale-factor")
    if (deviceScaleArg !== undefined) assertBrowserSessionDisplay(VIEWPORT, Number(deviceScaleArg))
    const requested = browserEnvironment({ viewport: VIEWPORT, ...await browserEnvironmentFromArgs(this.args) })
    assertBrowserSessionDisplay(requested.viewport ?? VIEWPORT, requested.deviceScaleFactor ?? 1)
    this.ownsBrowser = !this.options.browser
    this.browser = this.options.browser ?? await (this.options.launchBrowser ?? (() => launchChromiumBrowser({
      ownerHandlesSignals: this.options.ownerManagedLifecycle,
      ...(this.options.siteCertificate ? { args: [trustedCertificateArg(this.options.siteCertificate)] } : {}),
    })))()
    const resolved = await resolvePlaywrightBrowserEnvironment(browserEnvironmentCell(requested), this.browser)
    const unsupported = resolved.capabilities.filter(({ fidelity }) => fidelity === "unsupported").map(({ id }) => id)
    if (unsupported.length > 0) throw new Error(`${command} browser environment is unsupported: ${unsupported.join(", ")}`)
    const storageState = storageStateImport?.storageState ?? this.options.storageState
    const { orientation, deviceScaleFactor = 1 } = resolved.effective
    const viewport = orientedViewport(resolved.effective.viewport ?? VIEWPORT, orientation) ?? VIEWPORT
    assertBrowserSessionDisplay(viewport, deviceScaleFactor)
    if (this.options.video) {
      const size = browserVideoSize(this.options.video.size, viewport)!
      this.video = await BrowserSessionVideo.create(this.options.artifactsDirectory, size, { viewport, device_scale_factor: deviceScaleFactor }, this.options.video)
    }
    this.runtime = await createPlaywrightBrowserEnvironmentContext(this.browser, resolved, {
      beforePage: async (context) => {
        if (this.options.cursor) await context.addInitScript(browserPresentationInitScript(BROWSER_SESSION_CURSOR))
        this.video?.beginRecording()
      },
      contextOptions: { ...this.topology.contextOptions(), acceptDownloads: false, ...(storageState ? { storageState } : {}), ...this.video?.contextOptions() },
    })
    const context = this.runtime.context
    const page = this.page = this.runtime.page
    const bodies = this.options.captureBodies
    if ((bodies?.failed || bodies?.urlPatterns?.length) && !this.options.capture?.includes("network")) throw new Error(`${command} response body capture requires the network capture`)
    const requestBlocker = this.requestBlocker = new BrowserRequestBlocker(page)
    if (this.options.capture?.length) {
      this.capture = new BrowserSessionCapture(this.options.capture, new BrowserArtifactSession(this.options.artifactsDirectory, this.evidenceDirectory), this.initiatorIgnore, bodies, (request) => requestBlocker.blockedPattern(request), this.options.phpProfileDirectories)
      await this.capture.start(context, page, this.maxLifetimeMs)
    }
    if (this.video) await this.video.attach(page, context)
    await routeBrowserPreviewContextNetwork(context, this.topology.networkPolicy, this.topology.origins.localProxyOrigin, this.routeTracker)
    this.attachListeners(page)

    if (storageStateImport) this.auth = browserStorageStateAuthSummary(storageStateImport.summary)
    if (authRequest) {
      const php = this.target.php
      if (!php) throw new Error(`${command} auth=wordpress-admin requires a target that can run PHP`)
      const runner: PlaygroundCommandRunner = php.runPlaygroundCommand ?? (async (_command, server, runOptions) => await server.playground.run(runOptions) as PlaygroundRunResponse)
      this.auth = await installWordPressAdminAuthCookies({ command, cookieUrls: this.topology.authCookieUrls([this.topology.preview.effectiveOrigin]), page, runPlaygroundCommand: runner, runtimeSpec: this.options.runtimeSpec, server: php.server, userId: authRequest.userId })
    }
    if (loginRequest) {
      // Login posts wp-login.php, so it runs before the read-only network guard is installed.
      this.auth = await installWordPressLoginSession({ command, environment: this.options.environment, page, request: loginRequest, siteUrl: this.topology.preview.effectiveOrigin })
    }
    await this.installSessionGuard(context, page)
    // Routing would otherwise turn the HTTP cache off and inflate every repeat load.
    requestBlocker.clearCache = await keepBrowserHttpCache(page)

    if (this.options.startUrl !== false) {
      const startUrl = this.options.startUrl ?? argValue(this.args, "url") ?? "/"
      const step: BrowserInteractionStep = { kind: "navigate", url: startUrl }
      this.assertNavigationInScope(step, 0)
      this.startUrl = startUrl
      const start = this.video?.stepStart()
      let status: "passed" | "failed" = "failed"
      try {
        await executeBrowserInteractionStep(page, step, this.topology.preview.effectiveOrigin, this.stepTimeoutMs, this.screenshotWriter())
        status = "passed"
      } finally {
        this.video?.stepEnd(start, { act: 0, index: 0, kind: step.kind, status })
      }
    }
    this.lifetimeTimer = setTimeout(() => void this.close("max-lifetime").catch(() => undefined), this.maxLifetimeMs)
    this.lifetimeTimer.unref?.()
    this.touch()
    if (this.options.ownerManagedLifecycle) {
      const browserFailed = () => void this.close("error").catch(() => undefined)
      this.browser.once("disconnected", browserFailed)
      page.once("crash", browserFailed)
      page.once("close", browserFailed)
      if (!this.browser.isConnected() || page.isClosed()) browserFailed()
    }
  }

  act(steps: BrowserInteractionStep[], options: BrowserSessionActOptions = {}): Promise<BrowserSessionObservation> {
    return this.enqueueAct(steps, options, false)
  }

  takeChunk(steps: BrowserInteractionStep[]): Promise<BrowserSessionObservation> {
    return this.enqueueAct(steps, {}, true)
  }

  private enqueueAct(steps: BrowserInteractionStep[], options: BrowserSessionActOptions, take: boolean): Promise<BrowserSessionObservation> {
    // One act at a time keeps screenshot numbering, history, and the ledger deterministic.
    const run = this.queue.then(() => this.runAct(steps, options, take))
    this.queue = run.catch(() => undefined)
    return run
  }

  observe(options: BrowserSessionActOptions = {}): Promise<BrowserSessionObservation> {
    return this.act([], options)
  }

  info(): BrowserSessionInfo {
    return {
      schema: BROWSER_SESSION_SCHEMA,
      session_id: this.id,
      status: this.closeReason ? "closed" : "open",
      target: this.targetEvidence(),
      grants: { ...this.grants },
      read_only_network: this.readOnlyNetwork,
      ...(this.requestRules ? { request_rules: { schema: this.requestRules.rules.schema, applies_to: this.requestRules.rules.applies_to, default: this.requestRules.rules.default, rules: this.requestRules.rules.rules.length } } : {}),
      ...(this.initiatorIgnore.length ? { initiator_ignore: [...this.initiatorIgnore] } : {}),
      opened_at: this.openedAt,
      ...(this.idleDeadlineMs && !this.closeReason ? { idle_expires_at: new Date(this.idleDeadlineMs).toISOString() } : {}),
      max_expires_at: new Date(this.openedAtMs + this.maxLifetimeMs).toISOString(),
      acts: this.ledger.length,
      ...(this.page && !this.closeReason ? { url: this.page.url() } : {}),
      ...(this.auth ? { auth: this.auth } : {}),
      ...(this.closeReason ? { close_reason: this.closeReason } : {}),
    }
  }

  screenshots(): string[] {
    return [...this.staged]
  }

  replaySteps(): BrowserInteractionStep[] {
    const steps: BrowserInteractionStep[] = this.startUrl !== undefined ? [{ kind: "navigate", url: this.startUrl }] : []
    for (const entry of this.ledger) {
      if (entry.status === "refused") continue
      entry.results.forEach((result) => {
        if (result.status === "passed") steps.push(entry.steps[result.index])
      })
    }
    return steps
  }

  network(query: BrowserSessionNetworkQuery = {}): BrowserSessionNetworkLog {
    if (!this.capture?.capturesNetwork) throw Object.assign(new Error("Browser session network log requires the network capture (open with --capture network)."), { code: BROWSER_SESSION_NETWORK_NOT_CAPTURED_CODE })
    return { schema: BROWSER_SESSION_NETWORK_LOG_SCHEMA, session_id: this.id, status: this.closeReason ? "closed" : "open", ...this.capture.networkLog(query) }
  }

  close(reason: BrowserSessionCloseReason = "closed"): Promise<BrowserSessionCloseResult> {
    this.closeResult ??= this.finish(reason)
    return this.closeResult
  }

  private async runAct(rawSteps: BrowserInteractionStep[], options: BrowserSessionActOptions, take: boolean): Promise<BrowserSessionObservation> {
    if (this.closeReason) throw new BrowserSessionClosedError(this.id, this.closeReason)
    const page = this.page
    if (!page) throw new Error("Browser session has no page.")
    this.clearIdleTimer()
    const sequence = ++this.sequence
    const startedMs = Date.now()
    const startedAt = new Date(startedMs).toISOString()
    const actTiming = this.capture?.beginAct()
    try {
      const navigationEvidence = this.beginActNavigations(page.url(), startedMs)
      // Normal acts remain atomic on refusal. A take checks each step just
      // before execution so an invalid later step cannot preempt an earlier failure.
      const livePolicy = this.topology.networkPolicy
      const extension = planBrowserSessionScopeExtension(livePolicy, options, this.hostAdditions.length, sequence)
      if ("message" in extension) {
        const diagnostic: BrowserSessionRefusal = { code: BROWSER_SESSION_STEP_REFUSED_CODE, step_index: -1, requires: "scope-extension", ...extension }
        throw this.recordRefusal(rawSteps, sequence, startedAt, diagnostic)
      }
      const steps = take ? [...rawSteps] : this.validateSteps(rawSteps, sequence, startedAt, undefined, extension.policy)
      // The existing scope and browser route handlers share these live sets.
      for (const addition of extension.added) {
        const hosts = addition.kind === "navigate" ? livePolicy.navigateHosts : livePolicy.allowHosts
        hosts.add(addition.host)
        this.hostAdditions.push({ ...addition })
      }
      this.diagnostics.console = []
      this.diagnostics.pageErrors = []
      this.diagnostics.requests = []
      this.diagnostics.fulfilled = []
      const results: BrowserSessionStepResult[] = []
      let error: string | undefined
      let refusal: BrowserSessionRefusal | undefined
      for (const [index, rawStep] of steps.entries()) {
        let step = rawStep
        if (take) {
          try {
            step = steps[index] = this.validateSteps([rawStep], sequence, startedAt, index)[0]
          } catch (stepError) {
            if (!(stepError instanceof BrowserSessionStepRefusedError)) throw stepError
            error = boundedText(redactString(stepError.message))
            refusal = { ...stepError.diagnostic, message: error }
            break
          }
        }
        const stepStartedMs = Date.now()
        const videoStarted = this.video?.stepStart()
        const legacy = this.video ? { name: step.name, marker: step.marker, index: this.videoStepIndex++ } : undefined
        let pointer: BrowserPointerPoint | undefined
        const label = typeof step.name === "string" ? step.name : step.label
        const finishVideoStep = (status: "passed" | "failed") => this.video?.stepEnd(videoStarted, {
          act: sequence, index, kind: step.kind, status, pointer,
          ...(typeof label === "string" && label ? { label: boundedText(redactString(label)) } : {}),
          ...(step.marker ? { marker: boundedText(redactString(step.marker)) } : {}),
        }, legacy)
        try {
          await this.requestBlocker?.beginStep(step.kind)
          const outcome = await executeBrowserInteractionStep(page, step, this.topology.preview.effectiveOrigin, this.stepTimeoutMs, this.screenshotWriter(), videoStarted !== undefined, this.options.cursor ? BROWSER_SESSION_CURSOR : undefined, {
            requestBlocker: this.requestBlocker,
            apiRequestHostPolicy: (url) => this.apiRequestHostDecision(url),
            screenshotStyle: this.options.cursor ? BROWSER_PRESENTATION_SCREENSHOT_STYLE : undefined,
            recordPointer: this.video ? (point) => { pointer = point } : undefined,
          })
          if (outcome.apiRequest) this.capture?.recordApiRequest(browserApiRequestNetworkRecord(outcome.apiRequest, stepStartedMs))
          const failedAssertion = outcome.assertion && !outcome.assertion.passed
          const output = outcome.apiRequest ?? outcome.evaluate ?? outcome.inspection
          results.push({
            index,
            kind: step.kind,
            status: failedAssertion ? "failed" : "passed",
            duration_ms: Date.now() - stepStartedMs,
            ...finishVideoStep(failedAssertion ? "failed" : "passed"),
            ...(outcome.screenshot ? { screenshot: outcome.screenshot } : {}),
            ...(outcome.assertion ? { assertion: { passed: outcome.assertion.passed } } : {}),
            ...(output ? { output } : {}),
            ...(failedAssertion ? { error: `${step.kind} assertion failed` } : {}),
          })
          if (failedAssertion) {
            error = `step ${index} (${step.kind}) assertion failed`
            break
          }
        } catch (stepError) {
          const message = boundedText(redactString(stepError instanceof Error ? stepError.message : String(stepError)))
          results.push({ index, kind: step.kind, status: "failed", duration_ms: Date.now() - stepStartedMs, error: message, ...finishVideoStep("failed") })
          error = `step ${index} (${step.kind}) failed: ${message}`
          break
        }
      }
      await this.settle(page)
      this.recordActNavigation = undefined
      const navigations = navigationEvidence()
      const observation = await this.observation(page, sequence, results, error, options.screenshot === true)
      Object.assign(observation, navigations)
      if (extension.added.length) observation.network_policy = { added: extension.added }
      if (actTiming) observation.timing = await actTiming()
      this.ledger.push({
        sequence,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        status: error ? "failed" : "ok",
        steps,
        results,
        ...(refusal ? { refusal } : {}),
        url: observation.url,
        ...navigations,
        ...(navigations.navigations ? { navigations: navigations.navigations.map((entry) => ({ ...entry })) } : {}),
        ...(observation.screenshot ? { screenshot: observation.screenshot.artifact_path } : {}),
      })
      return observation
    } finally {
      this.recordActNavigation = undefined
      // Step-scoped and navigation blocks never outlive the act; session-scoped ones persist.
      await this.requestBlocker?.endAct().catch(() => undefined)
      this.capture?.endAct()
      this.touch()
    }
  }

  private beginActNavigations(lastUrl: string, startedMs: number): () => Pick<BrowserSessionObservation, "navigations" | "navigations_truncated"> {
    const navigations: BrowserSessionNavigation[] = []
    let truncated = false
    this.recordActNavigation = (url, sameDocument) => {
      if (url === lastUrl) return
      lastUrl = url
      const at_ms = Math.max(navigations.at(-1)?.at_ms ?? 0, Date.now() - startedMs)
      const redacted = redactUrl(url)
      const path = browserSitePath(redacted, this.topology.preview.effectiveOrigin)
      const entry = { at_ms, url: redacted, ...(path ? { path } : {}), same_document: sameDocument }
      if (navigations.length < MAX_NAVIGATIONS_PER_ACT) navigations.push(entry)
      else {
        navigations[MAX_NAVIGATIONS_PER_ACT - 1] = entry
        truncated = true
      }
    }
    return () => navigations.length ? { navigations, ...(truncated ? { navigations_truncated: true } : {}) } : {}
  }

  private recordRefusal(steps: BrowserInteractionStep[], sequence: number, startedAt: string, diagnostic: BrowserSessionRefusal): BrowserSessionStepRefusedError {
    this.ledger.push({ sequence, started_at: startedAt, finished_at: new Date().toISOString(), status: "refused", steps: Array.isArray(steps) ? steps : [], results: [], refusal: diagnostic })
    return new BrowserSessionStepRefusedError(diagnostic)
  }

  /** Validates and policy-checks every step before any of them runs, so a refused act changes nothing. */
  private validateSteps(rawSteps: BrowserInteractionStep[], sequence: number, startedAt: string, takeIndex?: number, policy = this.topology.networkPolicy): BrowserInteractionStep[] {
    const refuse = (refusal: Omit<BrowserSessionRefusal, "code">): never => {
      const diagnostic: BrowserSessionRefusal = { code: BROWSER_SESSION_STEP_REFUSED_CODE, ...refusal, step_index: takeIndex ?? refusal.step_index }
      throw takeIndex === undefined ? this.recordRefusal(rawSteps, sequence, startedAt, diagnostic) : new BrowserSessionStepRefusedError(diagnostic)
    }
    if (!Array.isArray(rawSteps)) return refuse({ step_index: -1, kind: "", requires: "valid-step", message: "act steps must be an array of browser-actions steps" })
    if (rawSteps.length > BROWSER_SESSION_MAX_STEPS_PER_ACT) {
      return refuse({ step_index: BROWSER_SESSION_MAX_STEPS_PER_ACT, kind: "", requires: "valid-step", message: `act accepts at most ${BROWSER_SESSION_MAX_STEPS_PER_ACT} steps; use wordpress.browser-actions for longer scripts` })
    }
    const validation = validateBrowserInteractionScript(rawSteps)
    if (!validation.valid) {
      const issue = validation.issues[0]
      return refuse({ step_index: issue.index, kind: String((rawSteps[issue.index] as { kind?: unknown } | undefined)?.kind ?? ""), requires: "valid-step", message: `step ${issue.index} is invalid: ${issue.message}` })
    }
    for (const [index, step] of validation.steps.entries()) {
      const stepClass = browserSessionStepClass(step.kind)
      if (stepClass === "unsupported") {
        refuse({ step_index: index, kind: step.kind, requires: "supported-step", message: `${step.kind} steps are not supported in a browser session` })
      }
      if (stepClass === "interactive" && !this.grants.interactive) {
        refuse({ step_index: index, kind: step.kind, requires: "interactive", message: `${step.kind} is an interactive step and requires the interactive grant; this session is read-only` })
      }
      if (stepClass === "input" && !this.grants.input) {
        refuse({ step_index: index, kind: step.kind, requires: "allow-input", message: `${step.kind} writes into a form field and requires allow-input=true (or allow-mutation=true)` })
      }
      if (stepClass === "mutation" && !this.grants.mutation) {
        refuse({ step_index: index, kind: step.kind, requires: "allow-mutation", message: `${step.kind} can change site state and requires allow-mutation=true` })
      }
      if (stepClass === "evaluate") {
        if (takeIndex !== undefined) refuse({ step_index: index, kind: step.kind, requires: "supported-step", message: "browser-session take does not run page JavaScript (evaluate steps)" })
        if (!this.grants.evaluate) refuse({ step_index: index, kind: step.kind, requires: "allow-evaluate", message: "evaluate runs arbitrary page JavaScript and requires allow-evaluate=true" })
        if (this.options.runtimeSpec) {
          try {
            assertRuntimeCommandAllowed("wordpress.browser-actions.evaluate", this.options.runtimeSpec.policy)
          } catch (policyError) {
            refuse({ step_index: index, kind: step.kind, requires: "allow-evaluate", message: policyError instanceof Error ? policyError.message : String(policyError) })
          }
        }
      }
      if (stepClass === "api-request") {
        if (!this.grants.apiRequest) refuse({ step_index: index, kind: step.kind, requires: "allow-api-request", message: "apiRequest is disabled for this session (opened with deny-api-request)" })
        const decision = this.apiRequestHostDecision(String(step.url ?? "").trim(), policy)
        if (!decision.allowed) {
          refuse({ step_index: index, kind: step.kind, requires: "api-request-host", message: `apiRequest to ${decision.host ?? "an invalid URL"} is not allowed (${decision.reason}); the host must be the site or declared with allow-host or navigate-host` })
        }
      }
      if (step.kind === "navigate") {
        try {
          this.assertNavigationInScope(step, index, policy)
        } catch (scopeError) {
          if (scopeError instanceof BrowserSessionStepRefusedError) refuse(scopeError.diagnostic)
          throw scopeError
        }
      }
    }
    return validation.steps
  }

  private assertNavigationInScope(step: BrowserInteractionStep, index: number, policy = this.topology.networkPolicy): void {
    const documentUrl = this.page && /^https?:/.test(this.page.url()) ? this.page.url() : this.topology.preview.effectiveOrigin
    const scope = policy === this.topology.networkPolicy ? this.topology.navigationScope : browserPreviewNavigationScope(this.topology.preview.effectiveOrigin, policy)
    const decision = scope.resolve(String(step.url ?? ""), documentUrl)
    if (decision.allowed) return
    throw new BrowserSessionStepRefusedError({
      code: BROWSER_SESSION_STEP_REFUSED_CODE,
      step_index: index,
      kind: step.kind,
      requires: "navigation-scope",
      message: `navigate to ${decision.rawOrigin ?? "an invalid URL"} is outside the session navigation scope (${decision.reason}); declare the host with navigate-host`,
    })
  }

  /** apiRequest bypasses browser route handlers, so its host is checked against the declared network hosts here. */
  private apiRequestHostDecision(url: string, policy: BrowserPreviewNetworkPolicy = this.topology.networkPolicy): BrowserApiRequestHostDecision {
    const documentUrl = this.page && /^https?:/.test(this.page.url()) ? this.page.url() : this.topology.preview.effectiveOrigin
    return browserApiRequestHostDecision(url, documentUrl, policy)
  }

  private async observation(page: Page, sequence: number, steps: BrowserSessionStepResult[], error: string | undefined, screenshot: boolean): Promise<BrowserSessionObservation> {
    const baseUrl = this.topology.preview.effectiveOrigin
    const url = page.url()
    const snapshot = /^(https?|data):/.test(url)
      ? await observeBrowserPageSnapshot(page, baseUrl).catch((snapshotError: unknown) => ({ title: "", text: "", text_truncated: false, outline: [], interactive: [], error: snapshotError instanceof Error ? snapshotError.message : String(snapshotError) }))
      : { title: "", text: "", text_truncated: false, outline: [], interactive: [] }
    const path = browserSitePath(url, baseUrl)
    const observation: BrowserSessionObservation = {
      schema: BROWSER_SESSION_OBSERVATION_SCHEMA,
      session_id: this.id,
      sequence,
      ok: !error,
      url: redactUrl(url),
      ...(path ? { path } : {}),
      status: this.lastDocumentStatus,
      title: snapshot.title,
      text: snapshot.text,
      text_truncated: snapshot.text_truncated,
      outline: snapshot.outline,
      interactive: snapshot.interactive,
      steps,
      console_errors: [...this.diagnostics.console],
      page_errors: [...this.diagnostics.pageErrors],
      failed_requests: [...this.diagnostics.requests],
      fulfilled_requests: [...this.diagnostics.fulfilled],
      ...(error ? { error } : {}),
    }
    if (screenshot) {
      try {
        const writer = this.screenshotWriter()
        let settled = false
        const written = await writer("observation.png", async (absolutePath) => { settled = await writeSettledScreenshot(page, absolutePath, { type: "png", fullPage: false, style: this.options.cursor ? BROWSER_PRESENTATION_SCREENSHOT_STYLE : undefined }) })
        observation.screenshot = { artifact_path: written.path, bytes: (await stat(join(this.options.artifactsDirectory, written.path))).size, content_type: "image/png", settled }
      } catch (screenshotError) {
        observation.screenshot_error = screenshotError instanceof Error ? screenshotError.message : String(screenshotError)
      }
    }
    return observation
  }

  /** Every screenshot (observation or `screenshot` step) is staged under one bounded, numbered directory. */
  private screenshotWriter() {
    return async (_fileName: string, write: (path: string) => Promise<void>) => {
      if (this.staged.length >= this.maxScreenshots) throw new Error(`Screenshot limit of ${this.maxScreenshots} reached for this session.`)
      const artifactPath = `${this.screenshotDirectory}/${this.screenshotPrefix}-${String(this.staged.length + 1).padStart(3, "0")}.png`
      const absolutePath = join(this.options.artifactsDirectory, artifactPath)
      await mkdir(dirname(absolutePath), { recursive: true })
      await write(absolutePath)
      if ((await stat(absolutePath)).size > DEFAULT_MAX_SCREENSHOT_BYTES) {
        await rm(absolutePath, { force: true })
        throw new Error("Screenshot exceeds the artifact size limit.")
      }
      this.staged.push(artifactPath)
      return { path: artifactPath, isDefault: false }
    }
  }

  /**
   * Waits until navigations the act started have finished, including the error
   * page Chrome commits after a blocked navigation (for example a form POST on a
   * read-only session). Without this an act can return on the old document and
   * the late error-page commit interrupts the next act's navigation.
   */
  private async settle(page: Page): Promise<void> {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS
    const unsettled = () => this.pendingNavigations.size > 0
      || (this.navigationErrorPendingSince !== undefined && Date.now() - this.navigationErrorPendingSince < NAVIGATION_ERROR_COMMIT_MS)
    while (unsettled() && Date.now() < deadline && !page.isClosed()) await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS))
    this.navigationErrorPendingSince = undefined
    await page.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined)
  }

  private attachListeners(page: Page): void {
    const isMainFrameNavigation = (request: Request): boolean => {
      try {
        return request.isNavigationRequest() && request.frame() === page.mainFrame()
      } catch {
        return false
      }
    }
    page.on("request", (request) => {
      if (isMainFrameNavigation(request)) this.pendingNavigations.add(request)
    })
    page.on("requestfinished", (request) => {
      this.pendingNavigations.delete(request)
    })
    page.on("requestfailed", (request) => {
      if (!this.pendingNavigations.delete(request)) return
      // A blocked or failed navigation (anything but a superseded one) commits
      // Chrome's error page shortly after the request fails.
      if (request.failure()?.errorText !== "net::ERR_ABORTED") this.navigationErrorPendingSince = Date.now()
    })
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return
      const url = frame.url()
      const path = browserSitePath(redactUrl(url), this.topology.preview.effectiveOrigin)
      if (path) this.video?.navigation(boundedText(path))
      if (this.recordActNavigation) {
        // Ignore fragments when matching requests: they aren't sent to the server.
        const documentCommit = this.navigationErrorPendingSince !== undefined
          || [...this.pendingNavigations].some((request) => request.url() === url.split("#", 1)[0])
        this.recordActNavigation(url, !documentCommit)
      }
      this.navigationErrorPendingSince = undefined
    })
    page.on("console", (message) => {
      if (message.type() !== "error") return
      pushBounded(this.diagnostics.console, { text: boundedText(redactString(message.text())), ...(message.location()?.url ? { url: redactUrl(message.location().url) } : {}) })
    })
    page.on("pageerror", (error) => {
      pushBounded(this.diagnostics.pageErrors, { message: boundedText(redactString(error.message)) })
    })
    page.on("requestfailed", (request) => {
      const rule = this.ruleBlocked.get(request)
      const pattern = this.requestBlocker?.blockedPattern(request)
      pushFailedRequest(this.diagnostics.requests, { url: redactUrl(request.url()), method: request.method(), resource_type: request.resourceType(), failure: boundedText(request.failure()?.errorText ?? "failed"), ...(rule === undefined ? {} : { request_rule: rule }), ...(pattern === undefined ? {} : { blocked_pattern: pattern }) })
    })
    page.on("response", (response) => {
      const request = response.request()
      try {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) this.lastDocumentStatus = response.status()
      } catch {
        // Service worker requests have no frame.
      }
      if (response.status() >= 400 && !this.ruleFulfilled.has(request)) pushFailedRequest(this.diagnostics.requests, { url: redactUrl(response.url()), method: request.method(), resource_type: request.resourceType(), status: response.status() })
    })
  }

  /**
   * Registered after preview routing so it runs first: refuses non-GET requests on
   * read-only sessions, requests the request rules block, and top-level
   * navigations that leave the navigation scope (for example a clicked link to an
   * undeclared host), then falls back to the preview routing policy for
   * everything else.
   */
  private async installSessionGuard(context: BrowserContext, page: Page): Promise<void> {
    await context.route("**/*", async (route) => {
      const request = route.request()
      if (this.readOnlyNetwork && !["GET", "HEAD"].includes(request.method())) {
        this.blockedMethods += 1
        await route.abort("blockedbyclient").catch(() => undefined)
        return
      }
      if (this.requestRules) {
        const acted = await applyBrowserRequestRulesToRoute(this.requestRules, route, request, (action) => {
          if (action.decision === "block") {
            this.ruleBlocked.set(request, action.rule)
            return
          }
          this.ruleFulfilled.add(request)
          pushBounded(this.diagnostics.fulfilled, { url: redactUrl(request.url()), method: request.method(), resource_type: request.resourceType(), status: action.status ?? 200, request_rule: action.rule })
        })
        if (acted !== null) return
      }
      let mainFrameNavigation = false
      try {
        mainFrameNavigation = request.isNavigationRequest() && request.frame() === page.mainFrame()
      } catch {
        mainFrameNavigation = false
      }
      if (mainFrameNavigation && /^https?:/.test(request.url())) {
        const decision = this.topology.navigationScope.resolve(request.url(), request.url())
        if (!decision.allowed) {
          if (this.blockedNavigations.length < MAX_DIAGNOSTICS_PER_ACT) this.blockedNavigations.push({ origin: decision.rawOrigin ?? "invalid", reason: decision.reason })
          await route.abort("blockedbyclient").catch(() => undefined)
          return
        }
      }
      await route.fallback().catch(() => undefined)
    })
  }

  private touch(): void {
    if (this.closeReason) return
    this.clearIdleTimer()
    this.idleDeadlineMs = Date.now() + this.idleTtlMs
    this.idleTimer = setTimeout(() => void this.close("idle-timeout").catch(() => undefined), this.idleTtlMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    this.idleDeadlineMs = undefined
  }

  private targetEvidence(): BrowserSiteTargetEvidence {
    return { kind: this.target.kind, origin: this.target.origin, disposable: this.target.disposable }
  }

  private networkPolicyEvidence(): BrowserSessionNetworkPolicyEvidence {
    const policy = browserPreviewNetworkPolicySummary(this.topology.networkPolicy)
    return {
      schema: BROWSER_SESSION_NETWORK_POLICY_SCHEMA,
      read_only: this.readOnlyNetwork,
      navigate_hosts: policy.navigateHosts,
      allow_hosts: policy.allowHosts,
      ...(this.hostAdditions.length ? { added: [...this.hostAdditions] } : {}),
      blocked_methods: this.blockedMethods,
      blocked_navigations: [...this.blockedNavigations],
      ...(this.requestBlocker?.countSummary().length ? { blocked_patterns: this.requestBlocker.countSummary() } : {}),
      ...(this.requestRules ? { request_rules: this.requestRules.evidence() } : {}),
      policy,
    }
  }

  private async finish(reason: BrowserSessionCloseReason): Promise<BrowserSessionCloseResult> {
    this.closeReason ??= reason
    this.clearIdleTimer()
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer)
    // An act in flight finishes before the context goes away; a timer firing mid-act does not truncate it.
    await this.queue.catch(() => undefined)
    const errors: string[] = []
    await this.video?.finishRecording()
    await this.requestBlocker?.dispose().catch(() => undefined)
    const capturedFiles = this.page ? await this.capture?.finish(this.page, this.openedAt, errors) : undefined
    await this.runtime?.close().catch((error: unknown) => errors.push(`context-close: ${error instanceof Error ? error.message : String(error)}`))
    if (this.browser && this.ownsBrowser) {
      for (const error of await closeBrowserAndDrainPreviewRoutes(this.browser, this.routeTracker)) errors.push(error.message)
    }
    const root = this.options.artifactsDirectory
    const video = this.video ? await this.video.finalize(root, `${this.evidenceDirectory}/video.webm`) : undefined
    if (video?.error) errors.push(`video: ${video.error}`)
    const files = {
      ...(video?.path ? { video_timeline: `${this.evidenceDirectory}/video-timeline.json` } : {}),
      summary: `${this.evidenceDirectory}/summary.json`,
      ledger: `${this.evidenceDirectory}/ledger.json`,
      steps: `${this.evidenceDirectory}/steps.json`,
      network_policy: `${this.evidenceDirectory}/network-policy.json`,
      ...capturedFiles,
    }
    const result: BrowserSessionCloseResult = {
      schema: BROWSER_SESSION_SCHEMA,
      session_id: this.id,
      status: "closed",
      reason: this.closeReason,
      target: this.targetEvidence(),
      opened_at: this.openedAt,
      closed_at: new Date().toISOString(),
      acts: this.ledger.filter((entry) => entry.status !== "refused").length,
      refused_acts: this.ledger.filter((entry) => entry.status === "refused").length,
      files,
      screenshots: [...this.staged],
      ...(video ? { video } : {}),
      ...(this.requestRules ? { request_rules: this.requestRules.countSummary() } : {}),
      ...(errors.length > 0 ? { errors } : {}),
    }
    try {
      await mkdir(join(root, this.evidenceDirectory), { recursive: true })
      await writeFile(join(root, files.ledger), `${JSON.stringify({ schema: BROWSER_SESSION_LEDGER_SCHEMA, session_id: this.id, target: this.targetEvidence(), grants: this.grants, ...(this.startUrl !== undefined ? { start_url: this.startUrl } : {}), entries: this.ledger.map(redactLedgerEntry) }, null, 2)}\n`)
      await writeFile(join(root, files.steps), `${JSON.stringify(this.replaySteps(), null, 2)}\n`)
      const networkPolicy = this.networkPolicyEvidence()
      await writeFile(join(root, files.network_policy), `${JSON.stringify(networkPolicy, null, 2)}\n`)
      if (files.video_timeline && video?.path && this.video) {
        await writeFile(join(root, files.video_timeline), `${JSON.stringify(this.video.timeline(video), null, 2)}\n`)
      }
      await writeFile(join(root, files.summary), `${JSON.stringify({ ...result, grants: this.grants, read_only_network: this.readOnlyNetwork, navigate_hosts: networkPolicy.navigate_hosts, allow_hosts: networkPolicy.allow_hosts, ...(this.auth ? { auth: this.auth } : {}) }, null, 2)}\n`)
    } catch (error) {
      if (!this.options.ownerManagedLifecycle) throw error
      result.errors = [...errors, `evidence-write: ${error instanceof Error ? error.message : String(error)}`]
    }
    await Promise.resolve(this.options.onClose?.(result)).catch(() => undefined)
    return result
  }
}

export interface PlaygroundBrowserSessionOptions extends Omit<BrowserSessionOpenOptions, "target" | "runtimeSpec"> {
  /** WordPress version for the disposable Playground. Defaults to the Codebox default. */
  wp?: string
  php?: string
  blueprint?: Record<string, unknown>
  mounts?: MountSpec[]
}

/**
 * Boots a disposable local Playground and opens a browser session on it. The
 * Playground server is torn down when the session closes (explicitly, idle, or
 * at max lifetime). The policy denies outbound network from the runtime.
 */
export async function openPlaygroundBrowserSession(options: PlaygroundBrowserSessionOptions): Promise<BrowserSession> {
  return startPlaygroundBrowserSession(options)
}

export async function runPlaygroundBrowserSessionTake(options: PlaygroundBrowserSessionOptions & { signal?: AbortSignal }, steps: unknown): Promise<BrowserSessionTakeResult> {
  return runTake(options, steps, () => startPlaygroundBrowserSession(options))
}

async function startPlaygroundBrowserSession(options: PlaygroundBrowserSessionOptions): Promise<PlaywrightBrowserSession> {
  const { wp, php, blueprint, mounts, onClose, ...sessionOptions } = options
  const runtimeSpec: RuntimeCreateSpec = {
    backend: "wordpress-playground",
    environment: { kind: "wordpress", version: wp ?? DEFAULT_WORDPRESS_VERSION, ...(php ? { phpVersion: php } : {}), blueprint: blueprint ?? { steps: [] } },
    policy: { network: "deny", filesystem: mounts?.length ? "readonly-mounts" : "sandbox", commands: [], secrets: "none", approvals: "never" },
    artifactsDirectory: join(options.artifactsDirectory, sessionOptions.evidenceDirectory ?? BROWSER_SESSION_DEFAULT_EVIDENCE_DIRECTORY, "runtime"),
  }
  const server = await startPlaygroundCliServer(runtimeSpec, mounts ?? [])
  const dispose = async () => { await server[Symbol.asyncDispose]() }
  try {
    return await startBrowserSession({
      ...sessionOptions,
      target: playgroundBrowserSiteTarget(server),
      runtimeSpec,
      onClose: async (result) => {
        await dispose().catch(() => undefined)
        await onClose?.(result)
      },
    })
  } catch (error) {
    await dispose().catch(() => undefined)
    throw error
  }
}

export interface BrowserSessionHostToolOptions {
  /** Canonical tool id, e.g. client/product_page_view. */
  name: string
  description?: string
  /** Accept `steps` from the agent. Read-only (path only) unless explicitly granted. */
  interactive?: boolean
  /** Validates or rewrites the agent-supplied path before navigation. */
  normalizePath?: (path: unknown) => string
  /** Shapes the observation into the tool output. Defaults to the session observation. */
  output?: (observation: BrowserSessionObservation) => JsonObject
  policy?: HostToolDefinition["policy"]
  runtime?: HostToolDefinition["runtime"]
  /** Capture an observation screenshot on every call. Defaults to true. */
  screenshot?: boolean
  /** Reject the tool call when a step fails instead of returning the failed observation. */
  throwOnStepError?: boolean
}

/**
 * Exposes a session as an agent host tool. The read-only form accepts only a
 * `path` to view; `steps` (click, back, and the rest of the session vocabulary)
 * are accepted only when the tool is created with `interactive: true`. Session
 * grants still apply, so input, mutation and evaluate stay refused unless the session
 * itself was opened with them.
 */
export function browserSessionHostTool(session: Pick<BrowserSession, "act">, options: BrowserSessionHostToolOptions): HostToolDefinition {
  const interactive = options.interactive === true
  const properties: Record<string, HostToolJsonSchema> = { path: { type: "string" } }
  if (interactive) properties.steps = { type: "array", items: { type: "object" } }
  return {
    name: options.name,
    description: options.description ?? (interactive
      ? "Run up to a few browser steps (navigate, click, press, back, reload, waitFor, screenshot) in the persistent browser session, or view a path, and return the page observation."
      : "Load a page of the site (read-only) and return its title, visible text, outline, interactive elements, and a screenshot artifact path."),
    parameters: interactive
      ? { type: "object", properties, additionalProperties: false }
      : { type: "object", required: ["path"], properties, additionalProperties: false },
    outputSchema: { type: "object", required: ["schema", "title", "text"] },
    ...(options.policy ? { policy: options.policy } : { policy: { capability: interactive ? "browser-session.interact" : "browser-session.read", risk: interactive ? "write" : "read", permissions: [interactive ? "browser-session:act" : "browser-session:get"] } }),
    ...(options.runtime ? { runtime: options.runtime } : {}),
    handler: async (input) => {
      const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {}
      if (record.steps !== undefined && !interactive) {
        throw new Error(`${options.name} is read-only; interactive steps require an explicit interactive grant.`)
      }
      const steps: BrowserInteractionStep[] = []
      if (record.path !== undefined || record.steps === undefined) {
        const path = options.normalizePath ? options.normalizePath(record.path ?? "") : String(record.path ?? "/")
        steps.push({ kind: "navigate", url: path, waitFor: "load" })
      }
      if (record.steps !== undefined) {
        if (!Array.isArray(record.steps)) throw new Error(`${options.name} steps must be an array.`)
        steps.push(...record.steps as BrowserInteractionStep[])
      }
      const observation = await session.act(steps, { screenshot: options.screenshot ?? true })
      if (!observation.ok && options.throwOnStepError) throw new Error(observation.error ?? `${options.name} step failed.`)
      return options.output ? options.output(observation) : observation as unknown as JsonObject
    },
  }
}

function redactLedgerEntry(entry: BrowserSessionLedgerEntry): BrowserSessionLedgerEntry {
  return { ...entry, ...(entry.url ? { url: redactUrl(entry.url) } : {}) }
}

/** Drops credentials, query strings, and fragments from URLs recorded in diagnostics. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return parsed.protocol
    parsed.username = ""
    parsed.password = ""
    const hadQuery = parsed.search.length > 0
    parsed.search = ""
    parsed.hash = ""
    return `${parsed.toString()}${hadQuery ? "?[redacted]" : ""}`
  } catch {
    return "[invalid-url]"
  }
}

function boundedText(text: string): string {
  return text.length > MAX_DIAGNOSTIC_TEXT_CHARS ? `${text.slice(0, MAX_DIAGNOSTIC_TEXT_CHARS)}…` : text
}

function pushBounded<T>(list: T[], value: T): void {
  if (list.length < MAX_DIAGNOSTICS_PER_ACT) list.push(value)
}

/**
 * Like pushBounded, but a request a rule or block pattern blocked is never the
 * one dropped: once the list is full it replaces the oldest entry nothing blocked. A page's
 * blocked trackers can fill the limit early in an act, and the write a rule
 * refused later is the entry that explains what the page then shows.
 */
function pushFailedRequest(list: BrowserSessionObservation["failed_requests"], value: BrowserSessionObservation["failed_requests"][number]): void {
  if (list.length < MAX_DIAGNOSTICS_PER_ACT) {
    list.push(value)
    return
  }
  if (value.request_rule === undefined && value.blocked_pattern === undefined) return
  const evict = list.findIndex((entry) => entry.request_rule === undefined && entry.blocked_pattern === undefined)
  if (evict === -1) return
  list.splice(evict, 1)
  list.push(value)
}

/** Upper bound an act waits for navigations it started, before observing the page. */
const SETTLE_TIMEOUT_MS = 5_000
/** How long a failed navigation may take to commit Chrome's error page. */
const NAVIGATION_ERROR_COMMIT_MS = 1_000
const SETTLE_POLL_MS = 25

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "")
}
