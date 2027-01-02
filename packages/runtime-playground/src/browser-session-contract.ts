import type { BrowserInteractionStep, BrowserInteractionStepKind } from "@automattic/wp-codebox-core"
import { BROWSER_INTERACTION_EXPECT_STATES, BROWSER_INTERACTION_REQUEST_BLOCK_SCOPES, BROWSER_INTERACTION_REQUEST_RESOURCE_TYPES } from "@automattic/wp-codebox-core"

/**
 * Everything a browser session can do, as data, so a product that gives sessions to an agent builds its tool from this
 * instead of keeping a list of its own that falls behind. `browser-session describe --json` prints it.
 *
 * The step classes the session enforces come from the same table, so a new step can't be added without saying here
 * what it does and what it needs.
 */
export const BROWSER_SESSION_CONTRACT_SCHEMA = "wp-codebox/browser-session-contract/v1" as const

export const BROWSER_SESSION_MAX_STEPS_PER_ACT = 10
export const BROWSER_SESSION_MAX_TAKE_STEPS = 200

/**
 * `observe` steps always run. `interactive` steps can be turned off, `input` and `mutation` steps need `allow-input` or
 * `allow-mutation`, `evaluate` needs `allow-evaluate`, and `api-request` can be turned off. A session runs no
 * `unsupported` step.
 */
export type BrowserSessionStepClass = "observe" | "interactive" | "input" | "mutation" | "evaluate" | "api-request" | "unsupported"

interface JsonSchema {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object"
  description?: string
  enum?: string[]
  pattern?: string
  minimum?: number
  maximum?: number
  items?: JsonSchema
  properties?: Record<string, JsonSchema>
  required?: string[]
  additionalProperties?: false
}

type StepField = Exclude<keyof BrowserInteractionStep, "kind">

interface StepDefinition {
  class: Exclude<BrowserSessionStepClass, "unsupported">
  /** For an agent: what the step does and how its fields are used. */
  summary: string
  fields: readonly StepField[]
  required?: readonly StepField[]
}

const TARGET = ["selector", "role", "name", "label", "exact", "nth"] as const

const STEPS: Record<BrowserInteractionStepKind, StepDefinition | "unsupported"> = {
  navigate: { class: "observe", summary: "Open url.", fields: ["url", "waitFor", "block", "timeout"], required: ["url"] },
  back: { class: "observe", summary: "Go back in the page's history.", fields: ["waitFor", "timeout"] },
  forward: { class: "observe", summary: "Go forward in the page's history.", fields: ["waitFor", "timeout"] },
  reload: { class: "observe", summary: "Load the page again.", fields: ["waitFor", "timeout"] },
  click: { class: "interactive", summary: "Click an element, or the one showing text.", fields: [...TARGET, "text", "timeout"] },
  hover: { class: "interactive", summary: "Point at an element, or the one showing text.", fields: [...TARGET, "text", "timeout"] },
  fill: { class: "input", summary: "Replace a field's value.", fields: [...TARGET, "value", "timeout"], required: ["value"] },
  type: { class: "input", summary: "Type value into an element key by key.", fields: [...TARGET, "value", "timeout"], required: ["value"] },
  select: { class: "input", summary: "Choose the option or options with this value or label.", fields: [...TARGET, "value", "values", "timeout"] },
  press: { class: "interactive", summary: "Press key, in an element if one is named.", fields: [...TARGET, "key", "timeout"], required: ["key"] },
  scroll: { class: "interactive", summary: "Scroll to an element, by a distance, or to the top or bottom of the page.", fields: [...TARGET, "by", "position", "timeout"] },
  drag: { class: "mutation", summary: "Drag an element, or from, onto to.", fields: [...TARGET, "from", "to", "timeout"], required: ["to"] },
  waitFor: { class: "observe", summary: "Wait for an element, a load state or a duration.", fields: [...TARGET, "waitFor", "duration", "timeout"] },
  pause: { class: "observe", summary: "Hold the page for durationMs, so that a viewer of the recording can follow.", fields: ["durationMs"], required: ["durationMs"] },
  expect: { class: "observe", summary: "Fail unless an element is in state.", fields: [...TARGET, "state", "timeout"] },
  inspect: { class: "observe", summary: "Report an element's size, position and computed styles.", fields: [...TARGET, "timeout"] },
  screenshot: { class: "observe", summary: "Save a screenshot at this point.", fields: ["name", "fullPage", "timeout"] },
  annotate: { class: "interactive", summary: "Draw on the recording: point out an element, or show a caption. Only the recording shows it.", fields: [...TARGET, "shape", "text", "id", "clear", "durationMs"] },
  apiRequest: { class: "api-request", summary: "Read url with the page's cookies and report the answer. GET and HEAD only.", fields: ["url", "method", "as", "maxBodyBytes", "timeout"], required: ["url"] },
  blockRequests: { class: "observe", summary: "Stop requests that match patterns, to see how the page does without them.", fields: ["patterns", "resourceTypes", "scope"], required: ["patterns"] },
  unblockRequests: { class: "observe", summary: "Allow blocked requests again: those that match patterns, or all.", fields: ["patterns"] },
  evaluate: { class: "evaluate", summary: "Run expression as JavaScript in the page and report its value.", fields: ["expression", "as", "maxResultBytes", "timeout"], required: ["expression"] },
  assertObservation: "unsupported",
  capture: "unsupported",
  callTool: "unsupported",
}

export function browserSessionStepClass(kind: BrowserInteractionStepKind): BrowserSessionStepClass {
  const step = STEPS[kind]
  return step === undefined || step === "unsupported" ? "unsupported" : step.class
}

const string = (description: string): JsonSchema => ({ type: "string", description })
const oneOf = (values: readonly string[], description: string): JsonSchema => ({ type: "string", enum: [...values], description })
const strings = (description: string, items: JsonSchema = { type: "string" }): JsonSchema => ({ type: "array", items, description })
const TARGET_OBJECT = { selector: { type: "string" }, role: { type: "string" }, name: { type: "string" }, label: { type: "string" } } satisfies Record<string, JsonSchema>

const FIELDS: Partial<Record<StepField, JsonSchema>> = {
  selector: string("A Playwright locator, such as CSS or text=..., when role, name and label can't name the element."),
  role: string("An ARIA role, such as button or link, with name."),
  name: string("With role: the accessible name, such as a button's label. For screenshot: the file's name."),
  label: string("A form field's label."),
  exact: { type: "boolean", description: "True to match the whole name or label, case-sensitively." },
  nth: { type: "integer", description: "Which match to use when several fit: 0 is the first, -1 the last." },
  text: string("The element's visible text, or what an annotation says."),
  url: string("An address, or a path on the site."),
  value: string("The text to enter, or the option to choose."),
  values: strings("The options to choose, in a list that takes several."),
  key: string("Such as Enter, Tab, Escape or Control+A."),
  waitFor: string("load, domcontentloaded or networkidle; for a waitFor step also selector:<locator>, or duration with duration."),
  duration: string("How long a waitFor step with waitFor duration waits, such as 500ms or 2s."),
  timeout: string("The longest the step may take, such as 20s."),
  state: oneOf(BROWSER_INTERACTION_EXPECT_STATES, "Defaults to visible."),
  by: { type: "object", description: "Pixels to scroll: right and down, or left and up when negative.", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"], additionalProperties: false },
  position: oneOf(["top", "bottom"], "Where on the page to scroll to."),
  from: { type: "object", description: "The element to drag, when the step names none.", properties: TARGET_OBJECT, additionalProperties: false },
  to: { type: "object", description: "Where to drop: an element, or x and y in the window.", properties: { ...TARGET_OBJECT, x: { type: "number" }, y: { type: "number" } }, additionalProperties: false },
  durationMs: { type: "integer", description: "Milliseconds, up to 10000." },
  fullPage: { type: "boolean", description: "True for the whole page rather than the window." },
  shape: oneOf(["highlight", "spotlight", "arrow", "label", "caption"], "How to point the element out; a caption needs none."),
  id: string("Names an annotation, to clear it later."),
  clear: strings("The annotations to remove, by id."),
  method: oneOf(["GET", "HEAD"], "Defaults to GET."),
  as: string("A label for the answer."),
  maxBodyBytes: { type: "integer", description: "The most of the answer to report, in bytes." },
  maxResultBytes: { type: "integer", description: "The most of the value to report, in bytes." },
  expression: string("JavaScript, whose value is reported as JSON."),
  patterns: strings("Addresses, with * for any characters, or /regular expressions/."),
  block: strings("For navigate: requests to stop while this page loads, as in patterns."),
  resourceTypes: strings("Only requests of these types.", { type: "string", enum: [...BROWSER_INTERACTION_REQUEST_RESOURCE_TYPES] }),
  scope: oneOf(BROWSER_INTERACTION_REQUEST_BLOCK_SCOPES, "step for the next step only, which is the default, or session."),
}

/** `site-files`: the site's files are on this machine, and the host names its must-use plugins with --php-profile-dir. */
export type BrowserSessionOptionNeed = "site-files"

interface OptionDefinition {
  schema: JsonSchema
  needs?: BrowserSessionOptionNeed
  /** The `browser-session open` flags the value stands for. */
  flags: (value: never) => string[]
}

const on = (...flags: string[]) => (value: boolean) => (value ? flags : [])
const boolean = (description: string): JsonSchema => ({ type: "boolean", description })

const OPTIONS = {
  viewport: {
    schema: { type: "object", description: "The window's size in pixels, such as 1440 by 900, or 390 by 844 for a phone.", properties: { width: { type: "integer", minimum: 200, maximum: 3840 }, height: { type: "integer", minimum: 200, maximum: 3840 } }, required: ["width", "height"], additionalProperties: false },
    flags: ({ width, height }: { width: number; height: number }) => ["--arg", `viewport=${width}x${height}`],
  },
  mobile: { schema: boolean("True to browse as a phone: touch, and the page's mobile layout. Set viewport too."), flags: on("--arg", "is-mobile=true", "--arg", "has-touch=true") },
  locale: { schema: { type: "string", description: "The browser's language, such as nl-NL.", pattern: "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$" }, flags: (value: string) => ["--arg", `locale=${value}`] },
  timezone: { schema: { type: "string", description: "The browser's time zone, such as Europe/Amsterdam.", pattern: "^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$" }, flags: (value: string) => ["--arg", `timezone=${value}`] },
  record: { schema: boolean("True to record the session as a video."), flags: on("--capture", "video") },
  cursor: { schema: boolean("True to draw the pointer and its clicks in the recording. Needs record."), flags: on("--cursor") },
  profile: { schema: boolean("True to measure the pages: web vitals, memory, time by script, and what started each request."), flags: on("--capture", "network,performance,cpu-profile,initiators") },
  find_slow_code: { schema: boolean("True to name the plugin, theme and function each slow request spent its time in. It slows the site down, so time pages without it."), needs: "site-files", flags: on("--capture", "network,php-profile") },
} satisfies Record<string, OptionDefinition>

export interface BrowserSessionContract {
  schema: typeof BROWSER_SESSION_CONTRACT_SCHEMA
  limits: { steps_per_act: number; take_steps: number }
  steps: Array<{ kind: BrowserInteractionStepKind; class: BrowserSessionStepClass; summary: string; fields: string[]; required: string[] }>
  /** JSON Schema of every field a step can have. */
  fields: Record<string, JsonSchema>
  /** What `open --options-json` takes, as JSON Schema, and what the host must have for it. */
  options: Record<string, { schema: JsonSchema; needs?: BrowserSessionOptionNeed }>
}

export function browserSessionContract(): BrowserSessionContract {
  const steps = Object.entries(STEPS).flatMap(([kind, step]) => (step === "unsupported" ? [] : [{ kind: kind as BrowserInteractionStepKind, class: step.class, summary: step.summary, fields: [...step.fields], required: [...(step.required ?? [])] }]))
  return {
    schema: BROWSER_SESSION_CONTRACT_SCHEMA,
    limits: { steps_per_act: BROWSER_SESSION_MAX_STEPS_PER_ACT, take_steps: BROWSER_SESSION_MAX_TAKE_STEPS },
    steps,
    fields: FIELDS as Record<string, JsonSchema>,
    options: Object.fromEntries(Object.entries(OPTIONS).map(([name, { schema, ...option }]) => [name, { schema, ...("needs" in option ? { needs: option.needs } : {}) }])),
  }
}

/** The `browser-session open` flags for `--options-json`. Null and false leave an option off. */
export function browserSessionOptionFlags(json: string): string[] {
  const options: unknown = JSON.parse(json)
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("--options-json must be a JSON object")
  return Object.entries(options).flatMap(([name, value]) => {
    const option = (OPTIONS as Record<string, OptionDefinition>)[name]
    if (!Object.hasOwn(OPTIONS, name)) throw new Error(`--options-json has no option ${name}; it takes ${Object.keys(OPTIONS).join(", ")}`)
    if (value === null) return []
    const problem = schemaProblem(value, option.schema)
    if (problem) throw new Error(`--options-json ${name} ${problem}`)
    return option.flags(value as never)
  })
}

/** What is wrong with a value, for the kinds of schema the options use. */
function schemaProblem(value: unknown, schema: JsonSchema): string | undefined {
  const { type, pattern, minimum, maximum, properties = {}, required = [] } = schema
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "must be an object"
    const extra = Object.keys(value).find((key) => !Object.hasOwn(properties, key))
    if (extra) return `has no ${extra}`
    const missing = required.find((key) => !Object.hasOwn(value, key))
    if (missing) return `needs ${missing}`
    for (const [key, entry] of Object.entries(value)) {
      const problem = schemaProblem(entry, properties[key])
      if (problem) return `${key} ${problem}`
    }
    return undefined
  }
  if (type === "integer") return Number.isInteger(value) && (value as number) >= (minimum ?? -Infinity) && (value as number) <= (maximum ?? Infinity) ? undefined : `must be a whole number from ${minimum} to ${maximum}`
  if (typeof value !== type) return `must be a ${type}`
  return pattern && !new RegExp(pattern).test(value as string) ? "is not valid" : undefined
}
