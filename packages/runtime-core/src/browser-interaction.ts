import { isPlainObject } from "./object-utils.js"
import type { JsonValue } from "./host-tool-registry.js"

export const BROWSER_INTERACTION_SCRIPT_SCHEMA = "wp-codebox/browser-interaction-script/v1" as const
export const BROWSER_TOOL_VERIFIER_RESULT_SCHEMA = "wp-codebox/browser-tool-verifier-result/v1" as const

/**
 * Backend-agnostic browser interaction step contract (issue #310).
 *
 * runtime-core declares the schema; a runtime backend (e.g. runtime-playground)
 * implements the executor that maps each step onto its driver. Steps are a thin,
 * stable mapping over locator-style actions — not a test-runner DSL.
 *
 * Layer purity: this type knows nothing about Playwright or Playground. It is the
 * shared contract any backend can satisfy.
 */
export const BROWSER_PAUSE_MAX_MS = 10_000

export const BROWSER_INTERACTION_STEP_KINDS = [
  "navigate",
  "back",
  "forward",
  "reload",
  "click",
  "fill",
  "type",
  "press",
  "drag",
  "hover",
  "select",
  "scroll",
  "pause",
  "waitFor",
  "evaluate",
  "expect",
  // Read-only: where an element is, what covers it, and the styles behind both.
  "inspect",
  "assertObservation",
  "screenshot",
  "capture",
  "callTool",
  "annotate",
  // Read-only GET/HEAD through the browser context's cookies; no page JS.
  "apiRequest",
  // Request blocking (abort only) for bisecting which request in a page flow causes a server-side effect.
  "blockRequests",
  "unblockRequests",
] as const

export type BrowserInteractionStepKind = typeof BROWSER_INTERACTION_STEP_KINDS[number]

export const BROWSER_RANDOM_WALK_SCHEMA = "wp-codebox/browser-random-walk/v1" as const
export const BROWSER_ACTION_CORPUS_SCHEMA = "wp-codebox/browser-action-corpus/v1" as const
export const BROWSER_ACTION_CORPUS_ARTIFACT_SCHEMA = "wp-codebox/browser-action-corpus-artifact/v1" as const

export const BROWSER_RANDOM_WALK_CONTEXTS = ["browser", "admin", "editor"] as const
export type BrowserRandomWalkContext = typeof BROWSER_RANDOM_WALK_CONTEXTS[number]

export const BROWSER_RANDOM_WALK_ACTION_FAMILIES = ["click", "fill", "press", "select", "navigate", "capture"] as const
export type BrowserRandomWalkActionFamily = typeof BROWSER_RANDOM_WALK_ACTION_FAMILIES[number]

/** Locator/element state checked by an `expect` step. */
export const BROWSER_INTERACTION_EXPECT_STATES = ["visible", "hidden", "attached", "detached", "enabled", "disabled", "checked", "unchecked", "editable"] as const

export type BrowserInteractionExpectState = typeof BROWSER_INTERACTION_EXPECT_STATES[number]

/**
 * How long a `blockRequests` step's patterns stay active. `step`: the next step
 * (block steps do not count) and the pause/waitFor/expect/screenshot steps right after
 * it, ending when another step starts or the act ends. `session`: until
 * `unblockRequests` or close.
 */
export const BROWSER_INTERACTION_REQUEST_BLOCK_SCOPES = ["step", "session"] as const
export type BrowserInteractionRequestBlockScope = typeof BROWSER_INTERACTION_REQUEST_BLOCK_SCOPES[number]

/** Playwright request resource types a `blockRequests` step can narrow to. */
export const BROWSER_INTERACTION_REQUEST_RESOURCE_TYPES = ["document", "stylesheet", "image", "media", "font", "script", "texttrack", "xhr", "fetch", "prefetch", "eventsource", "websocket", "manifest", "other"] as const

/** Most patterns one step may name. */
export const BROWSER_INTERACTION_MAX_REQUEST_BLOCK_PATTERNS = 50
const MAX_REQUEST_BLOCK_PATTERN_CHARS = 500

/**
 * Compiles a request block pattern into a RegExp matched against the full request URL.
 * `/source/flags` is a regular expression (flags limited to `i`, `m`, `s`, `u`);
 * anything else is a glob where `*` matches any run of characters, including `/`,
 * and every other character is literal (so `?` in a URL needs no escaping).
 * Throws on an invalid pattern.
 */
export function compileBrowserRequestBlockPattern(pattern: string): RegExp {
  if (typeof pattern !== "string" || pattern.trim().length === 0) throw new Error("pattern must be a non-empty string")
  if (pattern.length > MAX_REQUEST_BLOCK_PATTERN_CHARS) throw new Error(`pattern must be at most ${MAX_REQUEST_BLOCK_PATTERN_CHARS} characters`)
  const regex = /^\/(.+)\/([a-z]*)$/s.exec(pattern)
  if (regex) {
    if (!/^[imsu]*$/.test(regex[2])) throw new Error(`regex pattern flags must be drawn from i, m, s, u: ${pattern}`)
    try {
      return new RegExp(regex[1], regex[2])
    } catch (error) {
      throw new Error(`invalid regex pattern ${pattern}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const literal = (part: string) => part.replace(/[.*+?^$\{\}()|[\]\\/]/g, "\\$&")
  return new RegExp(`^${pattern.split("*").map(literal).join(".*")}$`, "s")
}

function requestBlockPatternIssues(value: unknown, field: string, report: (message: string) => void): void {
  if (!Array.isArray(value) || value.length === 0) {
    report(`${field} must be a non-empty array of glob or /regex/ patterns`)
    return
  }
  if (value.length > BROWSER_INTERACTION_MAX_REQUEST_BLOCK_PATTERNS) report(`${field} accepts at most ${BROWSER_INTERACTION_MAX_REQUEST_BLOCK_PATTERNS} patterns`)
  for (const pattern of value) {
    try {
      compileBrowserRequestBlockPattern(pattern as string)
    } catch (error) {
      report(`${field}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export interface BrowserInteractionTarget {
  /** Playwright locator string, e.g. CSS or `text=...`. */
  selector?: string
  /** ARIA role, paired with `name`. */
  role?: string
  /** Accessible name for a role target, or the output name on a screenshot step. */
  name?: string
  /** Label text for Playwright's getByLabel. */
  label?: string
  /** Match a role name or label case-sensitively and as a whole string. */
  exact?: boolean
  /** Zero-based match index (negative indices count from the end). */
  nth?: number
}

/** Drop target for a `drag` step: an element locator or absolute viewport coordinates. */
export type BrowserInteractionDragTarget = BrowserInteractionTarget | { x: number; y: number }

export interface BrowserInteractionStep extends BrowserInteractionTarget {
  kind: BrowserInteractionStepKind
  /** Navigation target for `navigate`. `back`, `forward`, and `reload` traverse the page's own history and accept an optional load-state `waitFor`. */
  url?: string
  /** Visible-text locator shortcut for `click`/`hover`. */
  text?: string
  /** Input value for `fill`/`type`, or option value for `select`. */
  value?: string
  /** Keyboard key for `press`. */
  key?: string
  /** Wait/load condition: domcontentloaded|load|networkidle|selector:<sel>|duration|painted|frame-painted:<iframe-selector>|frame-url-painted:<url-fragment>. */
  waitFor?: string
  /** Drag source locator for `drag`; a string is a Playwright selector. */
  from?: string | BrowserInteractionTarget
  /** Drag drop target for `drag`. */
  to?: BrowserInteractionDragTarget
  /** Option label/value(s) for `select`. */
  values?: string[]
  /** Arbitrary page JS for `evaluate` (policy-gated separately). */
  expression?: string
  /** Optional expected value an `evaluate` result must deep-equal to assert. */
  assert?: unknown
  /** Observation assertion for captured browser runtime evidence. */
  assertion?: string
  /** Expected locator state for `expect`. */
  state?: BrowserInteractionExpectState
  /** Optional free-form video timeline marker label. */
  marker?: string
  /** Optional iframe selector for `screenshot`; captures the iframe document instead of the top page. */
  frameSelector?: string
  /** Optional iframe URL fragment for `screenshot`; captures the matching iframe document instead of the top page. */
  frameUrl?: string
  /** Whether a screenshot captures the full document; defaults to true except during video capture. */
  fullPage?: boolean
  /** Optional wait duration (e.g. 500ms, 2s) for `waitFor`/`navigate`. */
  duration?: string
  /** Per-step timeout override (e.g. 5s). */
  timeout?: string
  /** Caller-provided host tool command name for `callTool`. */
  tool?: string
  /** JSON input passed to the caller-provided host tool. */
  input?: JsonValue
  /** HTTP method for `apiRequest`: `GET` (default) or `HEAD`. Nothing else is ever sent. */
  method?: string
  /** Response body byte budget for `apiRequest` (default 65536, at most 1048576). */
  maxBodyBytes?: number
  /** Serialized result byte budget for `evaluate` (default 65536, at most 1048576). */
  maxResultBytes?: number
  /** Optional caller label echoed on `apiRequest` and `evaluate` step outputs. */
  as?: string
  position?: "top" | "center" | "bottom"
  /** Additional vertical inset in pixels for captions. */
  offset?: number
  by?: { x: number; y: number }
  behavior?: "smooth" | "instant"
  /**
   * `scroll`: scrollIntoView block alignment. `navigate`: request block patterns
   * (glob or `/regex/`) aborted for the navigated document, until the next
   * navigation step (navigate, back, forward, reload) or the end of the act.
   */
  block?: "start" | "center" | "end" | string[]
  /** Request block patterns for `blockRequests` (required) and `unblockRequests` (optional; all when omitted). */
  patterns?: string[]
  /** Optional resource types a `blockRequests` step narrows to (e.g. xhr, fetch). */
  resourceTypes?: string[]
  /** `blockRequests` lifetime: `step` (default) covers the next step and the waits right after it; `session` lasts until `unblockRequests` or close. */
  scope?: BrowserInteractionRequestBlockScope
  id?: string
  shape?: "highlight" | "spotlight" | "arrow" | "label" | "caption"
  clear?: string[] | true
  style?: { variant?: "ring" | "box" | "underline"; padding?: number }
  anchor?: BrowserInteractionTarget & { placement?: "top" | "bottom" | "left" | "right" }
  /** Milliseconds for pause, scroll animation, or annotation. */
  durationMs?: number
  animate?: "draw" | "fade" | "none"
  direction?: "top" | "bottom" | "left" | "right" | "top-left" | "top-right" | "bottom-left" | "bottom-right"
}

export interface BrowserToolVerifierInputSummary {
  type: "null" | "boolean" | "number" | "string" | "array" | "object"
  keys?: string[]
  itemCount?: number
}

export interface BrowserToolVerifierResult {
  schema: typeof BROWSER_TOOL_VERIFIER_RESULT_SCHEMA
  status: "unsupported" | "ok" | "error"
  step: { index: number; kind: "callTool"; tool: string }
  tool: string
  inputSummary: BrowserToolVerifierInputSummary
  result?: JsonValue
  error?: { code: string; message: string }
  evidence: {
    redaction: { policy: "required"; sensitive: true; reason: string }
    rawInputSerialized: false
    rawSecretsSerialized: false
  }
  startedAt: string
  finishedAt: string
}

export interface BrowserRandomWalkContract {
  schema: typeof BROWSER_RANDOM_WALK_SCHEMA
  context: BrowserRandomWalkContext
  seed: string
  maxSteps: number
  actionFamilies: BrowserRandomWalkActionFamily[]
  startUrl?: string
  resetPolicy?: Record<string, unknown>
  metadata?: Record<string, unknown>
}

export interface BrowserRandomWalkPlan {
  schema: typeof BROWSER_RANDOM_WALK_SCHEMA
  status: "planned" | "unsupported"
  context: BrowserRandomWalkContext
  seed: string
  maxSteps: number
  actionFamilies: BrowserRandomWalkActionFamily[]
  steps: BrowserInteractionStep[]
  replay: Record<string, unknown>
  diagnostics: { code: string; message: string; metadata?: Record<string, unknown> }[]
}

export const BROWSER_ACTION_CORPUS_GENERATOR_KINDS = ["text", "email", "url", "search", "number", "password", "textarea", "checkbox", "radio", "select"] as const
export type BrowserActionCorpusGeneratorKind = typeof BROWSER_ACTION_CORPUS_GENERATOR_KINDS[number]

export type BrowserActionCorpusDescriptorKind = "link" | "button" | "input" | "textarea" | "select"

export interface BrowserActionCorpusDescriptor {
  id: string
  kind: BrowserActionCorpusDescriptorKind
  selector: string
  label?: string
  name?: string
  role?: string
  type?: string
  formId?: string
  href?: string
  optionValues?: string[]
  disabled?: boolean
  readonly?: boolean
  /** Adaptive exploration frame identity. Omitted for the main document and one-shot corpus discovery. */
  frameId?: string
}

export interface BrowserActionCorpusContract {
  schema: typeof BROWSER_ACTION_CORPUS_SCHEMA
  context: BrowserRandomWalkContext
  seed: string
  maxSteps: number
  startUrl?: string
  includeFamilies: BrowserRandomWalkActionFamily[]
  generatorPrefix: string
  metadata?: Record<string, unknown>
}

export interface BrowserActionCorpusPlan {
  schema: typeof BROWSER_ACTION_CORPUS_SCHEMA
  status: "planned" | "empty"
  context: BrowserRandomWalkContext
  seed: string
  maxSteps: number
  startUrl?: string
  descriptors: BrowserActionCorpusDescriptor[]
  steps: BrowserInteractionStep[]
  replay: {
    schema: typeof BROWSER_ACTION_CORPUS_SCHEMA
    seed: string
    maxSteps: number
    context: BrowserRandomWalkContext
    startUrl?: string
    descriptorIds: string[]
    steps: BrowserInteractionStep[]
  }
  observations: {
    descriptorsDiscovered: number
    descriptorsSelected: number
    stepsPlanned: number
    fillSteps: number
    clickSteps: number
    selectSteps: number
  }
  diagnostics: { code: string; message: string; metadata?: Record<string, unknown> }[]
}

export interface BrowserActionCorpusArtifact {
  schema: typeof BROWSER_ACTION_CORPUS_ARTIFACT_SCHEMA
  contract: BrowserActionCorpusContract
  plan: BrowserActionCorpusPlan
  capturedAt: string
}

export interface BrowserInteractionStepValidationIssue {
  index: number
  message: string
}

export interface BrowserInteractionScriptValidationResult {
  valid: boolean
  steps: BrowserInteractionStep[]
  issues: BrowserInteractionStepValidationIssue[]
}

function browserInteractionTargetIssues(
  target: BrowserInteractionTarget,
  description: string,
  report: (message: string) => void,
  { text, legacySelector, alternative }: { text?: string; legacySelector?: string; alternative?: boolean } = {},
): boolean {
  const modes = [target.selector, target.role, target.label, text, legacySelector, alternative || undefined]
    .filter((value) => value !== undefined).length
  if (modes > 1) report(`${description} cannot combine targeting modes`)
  if (target.selector !== undefined && (typeof target.selector !== "string" || !target.selector)) report(`${description} selector must be a non-empty string`)
  if (text !== undefined && (typeof text !== "string" || !text)) report(`${description} text must be a non-empty string`)
  if (legacySelector === "") report(`${description} selector condition must contain a selector`)
  if (target.role !== undefined && (typeof target.role !== "string" || !target.role || typeof target.name !== "string")) report(`${description} role requires a non-empty role and a string name`)
  if (target.name !== undefined && target.role === undefined) report(`${description} name requires role`)
  if (target.label !== undefined && (typeof target.label !== "string" || !target.label)) report(`${description} label must be a non-empty string`)
  if (target.exact !== undefined && (typeof target.exact !== "boolean" || (target.role === undefined && target.label === undefined))) report(`${description} exact requires a boolean and a role or label target`)
  if (target.nth !== undefined && (!Number.isSafeInteger(target.nth) || modes === 0 || alternative)) report(`${description} nth requires an integer and an element target`)
  return modes > 0
}

export function browserToolVerifierInputSummary(input: JsonValue): BrowserToolVerifierInputSummary {
  if (input === null) return { type: "null" }
  if (Array.isArray(input)) return { type: "array", itemCount: input.length }
  if (typeof input === "object") return { type: "object", keys: Object.keys(input).sort() }
  return { type: inputType(input) }
}

function inputType(input: string | number | boolean): "string" | "number" | "boolean" {
  if (typeof input === "string") return "string"
  if (typeof input === "number") return "number"
  return "boolean"
}

/**
 * Validate an ordered browser interaction script against the backend-agnostic
 * step contract. Returns normalized steps plus per-index issues; backends call
 * this before executing so every backend enforces the same contract.
 */
export function validateBrowserInteractionScript(input: unknown): BrowserInteractionScriptValidationResult {
  const issues: BrowserInteractionStepValidationIssue[] = []
  const steps: BrowserInteractionStep[] = []

  if (!Array.isArray(input)) {
    return { valid: false, steps, issues: [{ index: -1, message: "browser interaction script must be a JSON array of steps" }] }
  }

  input.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      issues.push({ index, message: "step must be an object" })
      return
    }

    const kind = raw.kind
    if (typeof kind !== "string" || !(BROWSER_INTERACTION_STEP_KINDS as readonly string[]).includes(kind)) {
      issues.push({ index, message: `step kind must be one of ${BROWSER_INTERACTION_STEP_KINDS.join(", ")}` })
      return
    }

    const step = raw as unknown as BrowserInteractionStep
    if (step.marker !== undefined && (typeof step.marker !== "string" || step.marker.trim().length === 0)) {
      issues.push({ index, message: "step marker must be a non-empty string" })
    }
    const hasText = typeof step.text === "string" && step.text.length > 0
    const report = (message: string) => issues.push({ index, message })
    const description = `${kind} step`
    const legacySelector = kind === "waitFor" && typeof step.waitFor === "string" && step.waitFor.startsWith("selector:") ? step.waitFor.slice("selector:".length) : undefined
    const hasAlternativeTarget = (kind === "drag" && step.from !== undefined)
      || (kind === "annotate" && step.shape === "label" && step.anchor !== undefined)
      || (kind === "scroll" && (step.position !== undefined || step.by !== undefined))
    const hasTarget = ["click", "hover", "fill", "type", "press", "select", "scroll", "waitFor", "expect", "inspect", "annotate", "drag"].includes(kind)
      && browserInteractionTargetIssues(step, description, report, {
        text: kind === "click" || kind === "hover" ? step.text : undefined,
        legacySelector,
        alternative: hasAlternativeTarget,
      })

    switch (kind as BrowserInteractionStepKind) {
      case "navigate":
        if (typeof step.url !== "string" || step.url.trim().length === 0) {
          issues.push({ index, message: "navigate step requires url" })
        }
        if (step.block !== undefined) requestBlockPatternIssues(step.block, "navigate step block", report)
        break
      case "blockRequests":
        requestBlockPatternIssues(step.patterns, "blockRequests step patterns", report)
        if (step.resourceTypes !== undefined && (!Array.isArray(step.resourceTypes) || step.resourceTypes.length === 0
          || step.resourceTypes.some((type) => !(BROWSER_INTERACTION_REQUEST_RESOURCE_TYPES as readonly string[]).includes(type)))) {
          report(`blockRequests step resourceTypes must be a non-empty array of ${BROWSER_INTERACTION_REQUEST_RESOURCE_TYPES.join(", ")}`)
        }
        if (step.scope !== undefined && !(BROWSER_INTERACTION_REQUEST_BLOCK_SCOPES as readonly string[]).includes(step.scope)) {
          report(`blockRequests step scope must be ${BROWSER_INTERACTION_REQUEST_BLOCK_SCOPES.join(" or ")}`)
        }
        break
      case "unblockRequests":
        if (step.patterns !== undefined && (!Array.isArray(step.patterns) || step.patterns.length === 0 || step.patterns.some((pattern) => typeof pattern !== "string" || pattern.length === 0))) {
          report("unblockRequests step patterns must be a non-empty array of patterns; omit it to unblock all")
        }
        break
      case "back":
      case "forward":
      case "reload":
        if (step.waitFor !== undefined && !["domcontentloaded", "load", "networkidle"].includes(String(step.waitFor))) {
          issues.push({ index, message: `${kind} step waitFor must be domcontentloaded, load, or networkidle` })
        }
        break
      case "click":
      case "hover":
        if (!hasTarget) report(`${description} requires selector, text, role and name, or label`)
        break
      case "fill":
      case "type":
        if (!hasTarget) report(`${description} requires selector, role and name, or label`)
        if (typeof step.value !== "string") issues.push({ index, message: `${kind} step requires value` })
        break
      case "press":
        if (typeof step.key !== "string" || step.key.length === 0) {
          issues.push({ index, message: "press step requires key" })
        }
        break
      case "drag":
        if (step.from === undefined ? !hasTarget : typeof step.from === "string" ? !step.from
          : !isPlainObject(step.from) || !browserInteractionTargetIssues(step.from, "drag source", report)) {
          report("drag step requires a source locator")
        }
        if (!isPlainObject(step.to) || !browserInteractionTargetIssues(step.to as BrowserInteractionTarget, "drag destination", report, {
          alternative: "x" in step.to && "y" in step.to && typeof step.to.x === "number" && typeof step.to.y === "number",
        })) report("drag step requires to as an element locator or { x, y }")
        break
      case "select":
        if (!hasTarget) report(`${description} requires selector, role and name, or label`)
        if (typeof step.value !== "string" && !Array.isArray(step.values)) {
          issues.push({ index, message: "select step requires value or values" })
        }
        break
      case "scroll":
        if (step.position !== undefined && step.position !== "top" && step.position !== "bottom") issues.push({ index, message: 'scroll step position must be "top" or "bottom"' })
        if (step.by !== undefined && (!isPlainObject(step.by) || typeof step.by.x !== "number" || typeof step.by.y !== "number")) issues.push({ index, message: "scroll step by must contain numeric x and y" })
        if (step.position !== undefined && step.by !== undefined) issues.push({ index, message: "scroll step cannot combine position and by" })
        if (step.behavior !== undefined && step.behavior !== "smooth" && step.behavior !== "instant") issues.push({ index, message: 'scroll step behavior must be "smooth" or "instant"' })
        if (step.durationMs !== undefined && (typeof step.durationMs !== "number" || !Number.isFinite(step.durationMs) || step.durationMs < 0 || step.durationMs > BROWSER_PAUSE_MAX_MS)) issues.push({ index, message: `scroll step durationMs must be between 0 and ${BROWSER_PAUSE_MAX_MS}` })
        if (step.block !== undefined && (typeof step.block !== "string" || !["start", "center", "end"].includes(step.block))) issues.push({ index, message: 'scroll step block must be "start", "center", or "end"' })
        break
      case "pause":
        if (typeof step.durationMs !== "number" || !Number.isInteger(step.durationMs) || step.durationMs < 0 || step.durationMs > BROWSER_PAUSE_MAX_MS) issues.push({ index, message: `pause step durationMs must be an integer between 0 and ${BROWSER_PAUSE_MAX_MS}` })
        break
      case "waitFor":
        if (!hasTarget && typeof step.waitFor !== "string") report(`${description} requires an element target or waitFor condition`)
        break
      case "evaluate":
        if (typeof step.expression !== "string" || step.expression.trim().length === 0) {
          issues.push({ index, message: "evaluate step requires expression" })
        }
        if (step.maxResultBytes !== undefined && (!Number.isSafeInteger(step.maxResultBytes) || step.maxResultBytes < 1 || step.maxResultBytes > BROWSER_EVALUATE_MAX_RESULT_BYTES)) {
          report(`evaluate step maxResultBytes must be an integer between 1 and ${BROWSER_EVALUATE_MAX_RESULT_BYTES}`)
        }
        browserStepOutputLabelIssues(step, report)
        break
      case "expect":
        if (!hasTarget) report(`${description} requires selector, role and name, or label`)
        if (step.state !== undefined && !(BROWSER_INTERACTION_EXPECT_STATES as readonly string[]).includes(step.state)) {
          issues.push({ index, message: `expect step state must be one of ${BROWSER_INTERACTION_EXPECT_STATES.join(", ")}` })
        }
        break
      case "inspect":
        if (!hasTarget) report(`${description} requires selector, role and name, or label`)
        break
      case "assertObservation":
        if (typeof step.assertion !== "string" || step.assertion.trim().length === 0) {
          issues.push({ index, message: "assertObservation step requires assertion" })
        } else if (!isBrowserInteractionObservationAssertion(step.assertion)) {
          issues.push({ index, message: "assertObservation supports no-console-errors, no-page-errors, request-count-by-host:<host><op><number>, and request-count-by-type:<type><op><number>" })
        }
        break
      case "screenshot":
        if (step.fullPage !== undefined && typeof step.fullPage !== "boolean") {
          issues.push({ index, message: "screenshot step fullPage must be a boolean" })
        }
        break
      case "capture":
        break
      case "callTool":
        if (typeof step.tool !== "string" || !/^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*$/i.test(step.tool)) {
          issues.push({ index, message: "callTool step requires tool as a stable canonical tool id such as client/search_docs" })
        }
        if (!Object.prototype.hasOwnProperty.call(step, "input")) {
          issues.push({ index, message: "callTool step requires input" })
        } else if (!isJsonValue(step.input)) {
          issues.push({ index, message: "callTool step input must be JSON-serializable" })
        }
        break
      case "apiRequest":
        browserApiRequestStepIssues(step, report)
        break
      case "annotate":
        if (step.clear !== undefined) {
          if (step.clear !== true && (!Array.isArray(step.clear) || step.clear.some((id) => typeof id !== "string" || !id))) issues.push({ index, message: "annotate clear must be true or an array of ids" })
          if (step.shape !== undefined) issues.push({ index, message: "annotate clear cannot include shape" })
          break
        }
        if (!( ["highlight", "spotlight", "arrow", "label", "caption"] as const).includes(step.shape as never)) issues.push({ index, message: "annotate requires shape: highlight, spotlight, arrow, label, or caption" })
        if (step.durationMs !== undefined && (!Number.isFinite(step.durationMs) || step.durationMs < 0)) issues.push({ index, message: "annotate durationMs must be a non-negative number" })
        if (step.animate !== undefined && !["draw", "fade", "none"].includes(step.animate)) issues.push({ index, message: "annotate animate must be draw, fade, or none" })
        if (["label", "caption"].includes(String(step.shape)) && !hasText) issues.push({ index, message: `annotate ${step.shape} requires text` })
        if (step.shape === "label" && step.anchor !== undefined && (!isPlainObject(step.anchor) || !browserInteractionTargetIssues(step.anchor, "annotate anchor", report))) report("annotate label anchor requires an element target")
        if (["highlight", "spotlight", "arrow", "label"].includes(String(step.shape)) && !hasTarget) report(`annotate ${step.shape} requires an element target`)
        if (step.shape === "caption" && step.position !== undefined && !["top", "center", "bottom"].includes(step.position)) issues.push({ index, message: "annotate caption position must be top, center, or bottom" })
        if (step.offset !== undefined && (step.shape !== "caption" || !Number.isFinite(step.offset) || step.offset < 0)) issues.push({ index, message: "annotate offset must be a non-negative number for captions" })
        if (step.shape === "arrow" && step.direction !== undefined && !["top", "bottom", "left", "right", "top-left", "top-right", "bottom-left", "bottom-right"].includes(step.direction)) issues.push({ index, message: "annotate arrow direction is invalid" })
        break
    }

    steps.push(step)
  })

  return { valid: issues.length === 0, steps, issues }
}

export const BROWSER_EVALUATE_DEFAULT_MAX_RESULT_BYTES = 64 * 1024
export const BROWSER_EVALUATE_MAX_RESULT_BYTES = 1024 * 1024

export const BROWSER_API_REQUEST_METHODS = ["GET", "HEAD"] as const
export const BROWSER_API_REQUEST_DEFAULT_MAX_BODY_BYTES = 64 * 1024
export const BROWSER_API_REQUEST_MAX_BODY_BYTES = 1024 * 1024

function browserApiRequestStepIssues(step: BrowserInteractionStep, report: (message: string) => void): void {
  if (typeof step.url !== "string" || step.url.trim().length === 0) {
    report("apiRequest step requires url")
  } else {
    try {
      const protocol = new URL(step.url.trim(), "http://relative.invalid").protocol
      if (protocol !== "http:" && protocol !== "https:") report("apiRequest step url must be http(s) or site-relative")
    } catch {
      report("apiRequest step url is invalid")
    }
  }
  if (step.method !== undefined && (typeof step.method !== "string" || !(BROWSER_API_REQUEST_METHODS as readonly string[]).includes(step.method.toUpperCase()))) {
    report("apiRequest step method must be GET or HEAD; apiRequest is read-only")
  }
  if (step.maxBodyBytes !== undefined && (!Number.isSafeInteger(step.maxBodyBytes) || step.maxBodyBytes < 1 || step.maxBodyBytes > BROWSER_API_REQUEST_MAX_BODY_BYTES)) {
    report(`apiRequest step maxBodyBytes must be an integer between 1 and ${BROWSER_API_REQUEST_MAX_BODY_BYTES}`)
  }
  browserStepOutputLabelIssues(step, report)
}

function browserStepOutputLabelIssues(step: BrowserInteractionStep, report: (message: string) => void): void {
  if (step.as !== undefined && (typeof step.as !== "string" || step.as.trim().length === 0 || step.as.length > 100)) {
    report(`${step.kind} step as must be a non-empty string of at most 100 characters`)
  }
}

/** True when an interaction script contains at least one policy-gated evaluate step. */
export function browserInteractionScriptUsesEvaluate(steps: readonly BrowserInteractionStep[]): boolean {
  return steps.some((step) => step.kind === "evaluate")
}

function isBrowserInteractionObservationAssertion(raw: string): boolean {
  const value = raw.trim()
  if (value === "no-console-errors" || value === "no-page-errors") return true
  if (value.startsWith("request-count-by-host:")) return /^.+(>=|<=|==|!=|=|>|<)\s*\d+$/.test(value.slice("request-count-by-host:".length).trim())
  if (value.startsWith("request-count-by-type:")) return /^.+(>=|<=|==|!=|=|>|<)\s*\d+$/.test(value.slice("request-count-by-type:".length).trim())
  return false
}

/** Exact caller-provided tool command names referenced by `callTool` steps. */
export function browserInteractionScriptToolCalls(steps: readonly BrowserInteractionStep[]): string[] {
  return [...new Set(steps.filter((step) => step.kind === "callTool" && typeof step.tool === "string").map((step) => step.tool as string))].sort()
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return Number.isFinite(value as number) || typeof value !== "number"
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue)
  }
  if (!isPlainObject(value)) {
    return false
  }
  return Object.values(value).every(isJsonValue)
}

export function browserRandomWalkContract(input: Record<string, unknown>): BrowserRandomWalkContract {
  const context = normalizeBrowserRandomWalkContext(input.context)
  const seed = typeof input.seed === "string" && input.seed.length > 0 ? input.seed : "browser-random-walk"
  const maxSteps = normalizeBrowserRandomWalkMaxSteps(input.maxSteps ?? input.max_steps)
  const families = normalizeBrowserRandomWalkActionFamilies(input.actionFamilies ?? input.action_families)
  return {
    schema: BROWSER_RANDOM_WALK_SCHEMA,
    context,
    seed,
    maxSteps,
    actionFamilies: families,
    startUrl: typeof input.startUrl === "string" ? input.startUrl : typeof input.start_url === "string" ? input.start_url : undefined,
    resetPolicy: isPlainObject(input.resetPolicy) ? input.resetPolicy : isPlainObject(input.reset_policy) ? input.reset_policy : undefined,
    metadata: isPlainObject(input.metadata) ? input.metadata : undefined,
  }
}

export function planBrowserRandomWalk(input: Record<string, unknown>): BrowserRandomWalkPlan {
  const contract = browserRandomWalkContract(input)
  const diagnostics: BrowserRandomWalkPlan["diagnostics"] = []
  const steps: BrowserInteractionStep[] = []
  const startUrl = contract.startUrl ?? defaultBrowserRandomWalkStartUrl(contract.context)

  if (!startUrl) {
    diagnostics.push({ code: "browser_random_walk_start_url_required", message: `Random walk context ${contract.context} requires startUrl.` })
  } else {
    steps.push({ kind: "navigate", url: startUrl, waitFor: "load" })
  }

  const budget = Math.max(contract.maxSteps - steps.length, 0)
  for (let index = 0; index < budget; index += 1) {
    const family = pickDeterministic(contract.actionFamilies, `${contract.seed}:${index}`)
    const step = browserRandomWalkStep(family, contract, index)
    if (step) steps.push(step)
  }

  if (steps.length === 0) {
    diagnostics.push({ code: "browser_random_walk_no_executable_steps", message: "Random walk planning produced no executable browser interaction steps." })
  }

  return {
    schema: BROWSER_RANDOM_WALK_SCHEMA,
    status: diagnostics.length > 0 ? "unsupported" : "planned",
    context: contract.context,
    seed: contract.seed,
    maxSteps: contract.maxSteps,
    actionFamilies: contract.actionFamilies,
    steps,
    replay: {
      schema: BROWSER_RANDOM_WALK_SCHEMA,
      seed: contract.seed,
      maxSteps: contract.maxSteps,
      actionFamilies: contract.actionFamilies,
      context: contract.context,
      startUrl,
      resetPolicy: contract.resetPolicy,
    },
    diagnostics,
  }
}

export function browserActionCorpusContract(input: Record<string, unknown>): BrowserActionCorpusContract {
  const context = normalizeBrowserRandomWalkContext(input.context)
  const seed = typeof input.seed === "string" && input.seed.length > 0 ? input.seed : "browser-action-corpus"
  return {
    schema: BROWSER_ACTION_CORPUS_SCHEMA,
    context,
    seed,
    maxSteps: normalizeBrowserRandomWalkMaxSteps(input.maxSteps ?? input.max_steps),
    startUrl: typeof input.startUrl === "string" ? input.startUrl : typeof input.start_url === "string" ? input.start_url : defaultBrowserRandomWalkStartUrl(context),
    includeFamilies: normalizeBrowserRandomWalkActionFamilies(input.includeFamilies ?? input.include_families),
    generatorPrefix: typeof input.generatorPrefix === "string" && input.generatorPrefix.length > 0 ? input.generatorPrefix : "wp-codebox",
    metadata: isPlainObject(input.metadata) ? input.metadata : undefined,
  }
}

export function planBrowserActionCorpus(contractInput: Record<string, unknown> | BrowserActionCorpusContract, descriptorsInput: readonly BrowserActionCorpusDescriptor[]): BrowserActionCorpusPlan {
  const contract = isBrowserActionCorpusContract(contractInput) ? contractInput : browserActionCorpusContract(contractInput)
  const diagnostics: BrowserActionCorpusPlan["diagnostics"] = []
  const descriptors = normalizeBrowserActionCorpusDescriptors(descriptorsInput)
  const candidates = seededBrowserActionCorpusOrder(descriptors, contract.seed)
  const steps: BrowserInteractionStep[] = []
  const descriptorIds: string[] = []

  for (const descriptor of candidates) {
    if (steps.length >= contract.maxSteps) break
    const planned = browserActionCorpusStep(descriptor, contract, steps.length)
    if (!planned || !contract.includeFamilies.includes(planned.family)) continue
    steps.push(planned.step)
    descriptorIds.push(descriptor.id)
  }

  if (steps.length === 0) {
    diagnostics.push({ code: "browser_action_corpus_no_steps", message: "No actionable controls produced executable seeded browser steps.", metadata: { descriptors: descriptors.length } })
  }

  const fillSteps = steps.filter((step) => step.kind === "fill" || step.kind === "press").length
  const clickSteps = steps.filter((step) => step.kind === "click").length
  const selectSteps = steps.filter((step) => step.kind === "select").length

  return {
    schema: BROWSER_ACTION_CORPUS_SCHEMA,
    status: steps.length > 0 ? "planned" : "empty",
    context: contract.context,
    seed: contract.seed,
    maxSteps: contract.maxSteps,
    startUrl: contract.startUrl,
    descriptors,
    steps,
    replay: {
      schema: BROWSER_ACTION_CORPUS_SCHEMA,
      seed: contract.seed,
      maxSteps: contract.maxSteps,
      context: contract.context,
      startUrl: contract.startUrl,
      descriptorIds,
      steps,
    },
    observations: {
      descriptorsDiscovered: descriptors.length,
      descriptorsSelected: descriptorIds.length,
      stepsPlanned: steps.length,
      fillSteps,
      clickSteps,
      selectSteps,
    },
    diagnostics,
  }
}

export function browserActionCorpusArtifact(contractInput: Record<string, unknown> | BrowserActionCorpusContract, descriptors: readonly BrowserActionCorpusDescriptor[], capturedAt: string): BrowserActionCorpusArtifact {
  const contract = isBrowserActionCorpusContract(contractInput) ? contractInput : browserActionCorpusContract(contractInput)
  return {
    schema: BROWSER_ACTION_CORPUS_ARTIFACT_SCHEMA,
    contract,
    plan: planBrowserActionCorpus(contract, descriptors),
    capturedAt,
  }
}

function isBrowserActionCorpusContract(value: Record<string, unknown> | BrowserActionCorpusContract): value is BrowserActionCorpusContract {
  return value.schema === BROWSER_ACTION_CORPUS_SCHEMA
}

function normalizeBrowserRandomWalkContext(value: unknown): BrowserRandomWalkContext {
  return (BROWSER_RANDOM_WALK_CONTEXTS as readonly string[]).includes(String(value)) ? value as BrowserRandomWalkContext : "browser"
}

function normalizeBrowserRandomWalkMaxSteps(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(numeric)) return 8
  return Math.max(1, Math.min(Math.floor(numeric), 50))
}

function normalizeBrowserRandomWalkActionFamilies(value: unknown): BrowserRandomWalkActionFamily[] {
  const raw = Array.isArray(value) ? value : []
  const normalized = raw.filter((item): item is BrowserRandomWalkActionFamily => (BROWSER_RANDOM_WALK_ACTION_FAMILIES as readonly string[]).includes(String(item)))
  return normalized.length > 0 ? [...new Set(normalized)] : ["click", "fill", "press", "capture"]
}

function defaultBrowserRandomWalkStartUrl(context: BrowserRandomWalkContext): string | undefined {
  if (context === "admin") return "/wp-admin/"
  if (context === "editor") return "/wp-admin/post-new.php"
  return "/"
}

function browserRandomWalkStep(family: BrowserRandomWalkActionFamily, contract: BrowserRandomWalkContract, index: number): BrowserInteractionStep | undefined {
  if (family === "navigate") return { kind: "navigate", url: contract.startUrl ?? defaultBrowserRandomWalkStartUrl(contract.context), waitFor: "load" }
  if (family === "click") return { kind: "click", selector: "a, button, input[type='submit'], .button" }
  if (family === "fill") return { kind: "fill", selector: "input[type='search'], input[type='text'], textarea", value: `fuzz-${contract.seed}-${index}` }
  if (family === "press") return { kind: "press", key: index % 2 === 0 ? "Tab" : "Escape" }
  if (family === "select") return { kind: "select", selector: "select", value: "" }
  if (family === "capture") return { kind: "capture" }
  return undefined
}

function normalizeBrowserActionCorpusDescriptors(descriptors: readonly BrowserActionCorpusDescriptor[]): BrowserActionCorpusDescriptor[] {
  const seen = new Set<string>()
  const normalized: BrowserActionCorpusDescriptor[] = []
  for (const descriptor of descriptors) {
    if (!descriptor || typeof descriptor.selector !== "string" || descriptor.selector.length === 0 || typeof descriptor.id !== "string" || descriptor.id.length === 0) continue
    if (descriptor.disabled || descriptor.readonly || seen.has(descriptor.id)) continue
    seen.add(descriptor.id)
    normalized.push({
      id: descriptor.id,
      kind: descriptor.kind,
      selector: descriptor.selector,
      ...(typeof descriptor.label === "string" && descriptor.label.length > 0 ? { label: descriptor.label } : {}),
      ...(typeof descriptor.name === "string" && descriptor.name.length > 0 ? { name: descriptor.name } : {}),
      ...(typeof descriptor.role === "string" && descriptor.role.length > 0 ? { role: descriptor.role } : {}),
      ...(typeof descriptor.type === "string" && descriptor.type.length > 0 ? { type: descriptor.type.toLowerCase() } : {}),
      ...(typeof descriptor.formId === "string" && descriptor.formId.length > 0 ? { formId: descriptor.formId } : {}),
      ...(typeof descriptor.href === "string" && descriptor.href.length > 0 ? { href: descriptor.href } : {}),
      ...(Array.isArray(descriptor.optionValues) ? { optionValues: descriptor.optionValues.filter((value) => typeof value === "string") } : {}),
    })
  }
  return normalized
}

function seededBrowserActionCorpusOrder(descriptors: readonly BrowserActionCorpusDescriptor[], seed: string): BrowserActionCorpusDescriptor[] {
  return [...descriptors].sort((a, b) => deterministicHash(`${seed}:${a.id}`) - deterministicHash(`${seed}:${b.id}`) || a.id.localeCompare(b.id))
}

function browserActionCorpusStep(descriptor: BrowserActionCorpusDescriptor, contract: BrowserActionCorpusContract, index: number): { family: BrowserRandomWalkActionFamily; step: BrowserInteractionStep } | undefined {
  if (descriptor.kind === "select") {
    const values = descriptor.optionValues?.filter((value) => value.length > 0) ?? []
    if (values.length === 0) return undefined
    return { family: "select", step: { kind: "select", selector: descriptor.selector, value: pickDeterministic(values, `${contract.seed}:${descriptor.id}`) } }
  }
  if (descriptor.kind === "textarea" || descriptor.kind === "input") {
    const type = normalizeBrowserActionCorpusGeneratorKind(descriptor.kind === "textarea" ? "textarea" : descriptor.type)
    if (type === "checkbox" || type === "radio") return { family: "click", step: { kind: "click", selector: descriptor.selector } }
    return { family: "fill", step: { kind: "fill", selector: descriptor.selector, value: browserActionCorpusGeneratedValue(type, contract, descriptor, index) } }
  }
  if (descriptor.kind === "button") return { family: "click", step: { kind: "click", selector: descriptor.selector } }
  if (descriptor.kind === "link") return { family: "click", step: { kind: "click", selector: descriptor.selector } }
  return undefined
}

function normalizeBrowserActionCorpusGeneratorKind(value: unknown): BrowserActionCorpusGeneratorKind {
  const normalized = String(value || "text").toLowerCase()
  if ((BROWSER_ACTION_CORPUS_GENERATOR_KINDS as readonly string[]).includes(normalized)) return normalized as BrowserActionCorpusGeneratorKind
  return "text"
}

function browserActionCorpusGeneratedValue(kind: BrowserActionCorpusGeneratorKind, contract: BrowserActionCorpusContract, descriptor: BrowserActionCorpusDescriptor, index: number): string {
  const suffix = deterministicHash(`${contract.seed}:${descriptor.id}:${index}`).toString(36).slice(0, 8)
  const prefix = contract.generatorPrefix.replace(/[^a-zA-Z0-9._-]+/g, "-") || "wp-codebox"
  if (kind === "email") return `${prefix}-${suffix}@example.test`
  if (kind === "url") return `https://example.test/${prefix}-${suffix}`
  if (kind === "number") return String((deterministicHash(`${contract.seed}:${descriptor.id}`) % 900) + 100)
  if (kind === "password") return `${prefix}-${suffix}-Passw0rd!`
  if (kind === "search") return `${prefix} search ${suffix}`
  if (kind === "textarea") return `${prefix} generated text ${suffix}`
  return `${prefix}-${suffix}`
}

function pickDeterministic<T>(items: readonly T[], seed: string): T {
  return items[deterministicHash(seed) % items.length] as T
}

function deterministicHash(input: string): number {
  let hash = 2166136261
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}
