import { readFile } from "node:fs/promises"
import { resolveCommandPath } from "@automattic/wp-codebox-core"
import type { BrowserContext, Request, Route } from "playwright"
import type { BrowserRequestRulesSummary } from "./browser-artifacts.js"
import { argValue } from "./command-args.js"

/**
 * Declarative per-request write rules for browser sessions and browser-actions
 * runs. Rules only narrow what `allow-mutation` already grants: a request the
 * rules allow still goes through the host network policy, and without
 * `allow-mutation` non-safe requests stay blocked whatever the rules say.
 */
export const BROWSER_REQUEST_RULES_SCHEMA = "wp-codebox/browser-request-rules/v1" as const
export const BROWSER_REQUEST_RULES_EVIDENCE_SCHEMA = "wp-codebox/browser-request-rules-evidence/v1" as const
export const BROWSER_REQUEST_RULES_INVALID_CODE = "invalid-browser-request-rules" as const
/** Decision label recorded when no rule matched. */
export const BROWSER_REQUEST_RULES_DEFAULT_RULE = "default" as const
/** Decision label recorded when a non-safe request is blocked because allow-mutation is absent. */
export const BROWSER_REQUEST_RULES_READ_ONLY_RULE = "allow-mutation" as const

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"])
const MAX_RECORDED_DECISIONS = 1000

export type BrowserRequestRuleDecision = "allow" | "block" | "fulfill"

/** A canned response a `fulfill` rule answers with. The request never reaches the server. */
export interface BrowserRequestRuleResponse {
  /** HTTP status, 200 to 599. Defaults to 200. */
  status: number
  /** Extra response headers. */
  headers: Record<string, string>
  /** The body as sent: `json` is serialized here, and `body` is used as is. */
  body: string
  /** The content type, from `headers` or defaulted from `json` / `body`. */
  content_type: string
}

export interface BrowserRequestRule {
  id: string
  /** Uppercased HTTP methods. Absent means any method. */
  methods?: string[]
  /** Exact host (optionally host:port) or a `*.` suffix glob matching subdomains. Absent means any host. */
  host?: string
  /** Regex source matched against pathname plus search. Absent means any path. */
  path?: string
  /** Regex source matched against the request body. Absent means any body; a request without a body never matches it. */
  body?: string
  decision: BrowserRequestRuleDecision
  /** Required when `decision` is `fulfill`, and only then. */
  response?: BrowserRequestRuleResponse
}

export interface BrowserRequestRules {
  schema: typeof BROWSER_REQUEST_RULES_SCHEMA
  applies_to: "non-safe" | "all"
  /** A fallback can allow or block; only a rule can fulfill. */
  default: "allow" | "block"
  method_override?: { query_params: string[]; headers: string[] }
  rules: BrowserRequestRule[]
}

export interface BrowserRequestRulesIssue {
  path: string
  message: string
}

export class BrowserRequestRulesValidationError extends Error {
  readonly code = BROWSER_REQUEST_RULES_INVALID_CODE
  constructor(readonly issues: BrowserRequestRulesIssue[], source?: string) {
    super(`Invalid ${BROWSER_REQUEST_RULES_SCHEMA} request rules${source ? ` in ${source}` : ""}: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`)
    this.name = "BrowserRequestRulesValidationError"
  }

  toJSON(): { name: string; message: string; code: string; issues: BrowserRequestRulesIssue[] } {
    return { name: this.name, message: this.message, code: this.code, issues: this.issues }
  }
}

const TOP_LEVEL_KEYS = new Set(["schema", "applies_to", "default", "method_override", "rules"])
const RULE_KEYS = new Set(["id", "methods", "host", "path", "body", "decision", "response"])
const RESPONSE_KEYS = new Set(["status", "headers", "json", "body"])
const OVERRIDE_KEYS = new Set(["query_params", "headers"])

/** Validates a parsed rules document. Throws one error listing every issue found. */
export function parseBrowserRequestRules(value: unknown, source?: string): BrowserRequestRules {
  const issues: BrowserRequestRulesIssue[] = []
  const issue = (path: string, message: string) => { issues.push({ path, message }) }
  if (!isRecord(value)) throw new BrowserRequestRulesValidationError([{ path: "$", message: "must be a JSON object" }], source)
  for (const key of Object.keys(value)) if (!TOP_LEVEL_KEYS.has(key)) issue(`$.${key}`, "unknown field")
  if (value.schema !== BROWSER_REQUEST_RULES_SCHEMA) issue("$.schema", `must be ${JSON.stringify(BROWSER_REQUEST_RULES_SCHEMA)}`)
  const appliesTo = value.applies_to ?? "non-safe"
  if (appliesTo !== "non-safe" && appliesTo !== "all") issue("$.applies_to", "must be non-safe or all")
  const fallback = value.default
  if (fallback !== "allow" && fallback !== "block") issue("$.default", "must be allow or block")

  let methodOverride: BrowserRequestRules["method_override"]
  if (value.method_override !== undefined) {
    const override = value.method_override
    if (!isRecord(override)) {
      issue("$.method_override", "must be an object")
    } else {
      for (const key of Object.keys(override)) if (!OVERRIDE_KEYS.has(key)) issue(`$.method_override.${key}`, "unknown field")
      const queryParams = stringList(override.query_params ?? [], "$.method_override.query_params", issue)
      const headers = stringList(override.headers ?? [], "$.method_override.headers", issue)
      methodOverride = { query_params: queryParams, headers: headers.map((header) => header.toLowerCase()) }
    }
  }

  const rules: BrowserRequestRule[] = []
  if (!Array.isArray(value.rules)) {
    issue("$.rules", "must be an array")
  } else {
    const seen = new Set<string>()
    value.rules.forEach((raw, index) => {
      const at = `$.rules[${index}]`
      if (!isRecord(raw)) {
        issue(at, "must be an object")
        return
      }
      for (const key of Object.keys(raw)) if (!RULE_KEYS.has(key)) issue(`${at}.${key}`, "unknown field")
      const id = raw.id
      if (typeof id !== "string" || id.trim() === "") {
        issue(`${at}.id`, "must be a non-empty string")
      } else if (id === BROWSER_REQUEST_RULES_DEFAULT_RULE || id === BROWSER_REQUEST_RULES_READ_ONLY_RULE) {
        issue(`${at}.id`, `${JSON.stringify(id)} is reserved`)
      } else if (seen.has(id)) {
        issue(`${at}.id`, `duplicate rule id ${JSON.stringify(id)}`)
      } else {
        seen.add(id)
      }
      if (raw.decision !== "allow" && raw.decision !== "block" && raw.decision !== "fulfill") issue(`${at}.decision`, "must be allow, block, or fulfill")
      const rule: BrowserRequestRule = { id: String(id ?? ""), decision: raw.decision as BrowserRequestRuleDecision }
      if (raw.decision === "fulfill") {
        const response = parseRuleResponse(raw.response, `${at}.response`, issue)
        if (response) rule.response = response
      } else if (raw.response !== undefined) {
        issue(`${at}.response`, "is only allowed when decision is fulfill")
      }
      if (raw.methods !== undefined) {
        const methods = stringList(raw.methods, `${at}.methods`, issue)
        if (Array.isArray(raw.methods) && raw.methods.length === 0) issue(`${at}.methods`, "must not be empty; omit it to match any method")
        for (const method of methods) if (!/^[A-Za-z]+$/.test(method)) issue(`${at}.methods`, `invalid HTTP method ${JSON.stringify(method)}`)
        rule.methods = methods.map((method) => method.toUpperCase())
      }
      if (raw.host !== undefined) {
        if (typeof raw.host !== "string" || !/^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/.test(raw.host)) issue(`${at}.host`, "must be an exact host or a *.suffix glob")
        else rule.host = raw.host.toLowerCase()
      }
      for (const field of ["path", "body"] as const) {
        const pattern = raw[field]
        if (pattern === undefined) continue
        if (typeof pattern !== "string") {
          issue(`${at}.${field}`, "must be a regex string")
          continue
        }
        try {
          new RegExp(pattern)
          rule[field] = pattern
        } catch (error) {
          issue(`${at}.${field}`, `invalid regex: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      rules.push(rule)
    })
  }

  if (issues.length > 0) throw new BrowserRequestRulesValidationError(issues, source)
  return {
    schema: BROWSER_REQUEST_RULES_SCHEMA,
    applies_to: appliesTo as BrowserRequestRules["applies_to"],
    default: fallback as BrowserRequestRules["default"],
    ...(methodOverride ? { method_override: methodOverride } : {}),
    rules,
  }
}

/**
 * Loads rules from a file reference, following the steps-json convention:
 * a path, `@<path>`, or an inline JSON object.
 */
export async function loadBrowserRequestRules(reference: string): Promise<BrowserRequestRules> {
  const trimmed = reference.trim()
  if (!trimmed) throw new BrowserRequestRulesValidationError([{ path: "request-rules", message: "must name a rules file" }])
  const inline = trimmed.startsWith("{")
  const sourcePath = inline ? undefined : resolveCommandPath(trimmed.startsWith("@") ? trimmed.slice(1) : trimmed)
  let text = trimmed
  if (sourcePath) {
    try {
      text = await readFile(sourcePath, "utf8")
    } catch (error) {
      throw new Error(`request-rules could not read ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new BrowserRequestRulesValidationError([{ path: "$", message: `must be valid JSON: ${error instanceof Error ? error.message : String(error)}` }], sourcePath)
  }
  return parseBrowserRequestRules(parsed, sourcePath)
}

/** Resolves `request-rules=<path>` from browser command args. */
export async function browserRequestRulesFromArgs(args: string[]): Promise<BrowserRequestRules | undefined> {
  const reference = argValue(args, "request-rules")
  return reference === undefined ? undefined : await loadBrowserRequestRules(reference)
}

export interface BrowserRequestRuleInput {
  method: string
  url: string
  headers?: Record<string, string>
  /** The request body as text, or null/absent when there is none. */
  body?: string | null
}

export interface BrowserRequestRuleOutcome {
  /** True when the rules were evaluated (false for safe methods under applies_to non-safe). */
  evaluated: boolean
  method: string
  effective_method: string
  rule?: string
  decision: BrowserRequestRuleDecision
  /** Set when `decision` is `fulfill`. */
  response?: BrowserRequestRuleResponse
}

/** Pure decision function: first matching rule wins, otherwise the default. */
export function decideBrowserRequest(rules: BrowserRequestRules, request: BrowserRequestRuleInput): BrowserRequestRuleOutcome {
  const method = request.method.toUpperCase()
  let url: URL | undefined
  try {
    url = new URL(request.url)
  } catch {
    url = undefined
  }
  const effectiveMethod = effectiveRequestMethod(rules, method, url, request.headers ?? {})
  // A request skips non-safe rules only when both the wire method and any override are safe.
  if (rules.applies_to === "non-safe" && SAFE_METHODS.has(method) && SAFE_METHODS.has(effectiveMethod)) {
    return { evaluated: false, method, effective_method: effectiveMethod, decision: "allow" }
  }
  for (const rule of rules.rules) {
    if (ruleMatches(rule, effectiveMethod, url, request.body ?? null)) return { evaluated: true, method, effective_method: effectiveMethod, rule: rule.id, decision: rule.decision, ...(rule.response ? { response: rule.response } : {}) }
  }
  return { evaluated: true, method, effective_method: effectiveMethod, rule: BROWSER_REQUEST_RULES_DEFAULT_RULE, decision: rules.default }
}

function effectiveRequestMethod(rules: BrowserRequestRules, method: string, url: URL | undefined, headers: Record<string, string>): string {
  const override = rules.method_override
  if (!override) return method
  for (const name of override.query_params) {
    const value = url?.searchParams.get(name)?.trim()
    if (value) return value.toUpperCase()
  }
  const lowered = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
  for (const name of override.headers) {
    const value = lowered[name]?.trim()
    if (value) return value.toUpperCase()
  }
  return method
}

function ruleMatches(rule: BrowserRequestRule, method: string, url: URL | undefined, body: string | null): boolean {
  if (rule.methods && !rule.methods.includes(method)) return false
  if (rule.host !== undefined) {
    if (!url) return false
    const hostname = url.hostname.toLowerCase()
    const host = url.host.toLowerCase()
    if (rule.host.startsWith("*.")) {
      const suffix = rule.host.slice(1)
      if (!hostname.endsWith(suffix) && !host.endsWith(suffix)) return false
    } else if (rule.host !== hostname && rule.host !== host) {
      return false
    }
  }
  if (rule.path !== undefined) {
    if (!url) return false
    if (!new RegExp(rule.path).test(`${url.pathname}${url.search}`)) return false
  }
  if (rule.body !== undefined) {
    if (body === null || !new RegExp(rule.body).test(body)) return false
  }
  return true
}

function parseRuleResponse(value: unknown, at: string, issue: (path: string, message: string) => void): BrowserRequestRuleResponse | undefined {
  if (!isRecord(value)) {
    issue(at, "must be an object when decision is fulfill")
    return undefined
  }
  for (const key of Object.keys(value)) if (!RESPONSE_KEYS.has(key)) issue(`${at}.${key}`, "unknown field")
  const status = value.status ?? 200
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) issue(`${at}.status`, "must be an integer from 200 to 599")
  const headers: Record<string, string> = {}
  if (value.headers !== undefined) {
    if (!isRecord(value.headers)) {
      issue(`${at}.headers`, "must be an object of header names to string values")
    } else {
      for (const [name, header] of Object.entries(value.headers)) {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || typeof header !== "string") issue(`${at}.headers.${name}`, "must be a valid header name with a string value")
        else headers[name.toLowerCase()] = header
      }
    }
  }
  if (value.json !== undefined && value.body !== undefined) issue(at, "may set json or body, not both")
  if (value.body !== undefined && typeof value.body !== "string") issue(`${at}.body`, "must be a string; use json for a JSON value")
  const isJson = value.json !== undefined
  const body = isJson ? JSON.stringify(value.json) : typeof value.body === "string" ? value.body : ""
  const contentType = headers["content-type"] ?? (isJson ? "application/json; charset=utf-8" : "text/plain; charset=utf-8")
  delete headers["content-type"]
  return { status: status as number, headers, body, content_type: contentType }
}

export interface BrowserRequestRuleDecisionRecord {
  method: string
  effective_method: string
  url: string
  rule: string
  decision: BrowserRequestRuleDecision
}

export interface BrowserRequestRulesEvidence {
  schema: typeof BROWSER_REQUEST_RULES_EVIDENCE_SCHEMA
  rules_schema: typeof BROWSER_REQUEST_RULES_SCHEMA
  applies_to: BrowserRequestRules["applies_to"]
  default: BrowserRequestRules["default"]
  allow_mutation: boolean
  decisions: BrowserRequestRuleDecisionRecord[]
  decisions_truncated: boolean
  /** Per rule id (or `default` / `allow-mutation`): allowed and blocked request counts, and `fulfilled` once a rule has answered one. */
  counts: Record<string, BrowserRequestRuleCount>
}

export interface BrowserRequestRuleCount {
  allowed: number
  blocked: number
  /** Requests a fulfill rule answered with its canned response. */
  fulfilled?: number
}

/**
 * Applies rules to live requests and records every decision. Without
 * `allowMutation`, non-safe requests are blocked before the rules run.
 */
export class BrowserRequestRulesEngine {
  private readonly decisions: BrowserRequestRuleDecisionRecord[] = []
  private readonly counts: Record<string, BrowserRequestRuleCount> = {}
  private truncated = false

  constructor(readonly rules: BrowserRequestRules, readonly allowMutation: boolean) {}

  decide(request: BrowserRequestRuleInput): BrowserRequestRuleOutcome {
    const outcome = decideBrowserRequest(this.rules, request)
    if (!this.allowMutation && (!SAFE_METHODS.has(outcome.method) || !SAFE_METHODS.has(outcome.effective_method))) {
      const blocked: BrowserRequestRuleOutcome = { ...outcome, evaluated: true, rule: BROWSER_REQUEST_RULES_READ_ONLY_RULE, decision: "block" }
      this.record(request.url, blocked)
      return blocked
    }
    if (outcome.evaluated) this.record(request.url, outcome)
    return outcome
  }

  evidence(): BrowserRequestRulesEvidence {
    return {
      schema: BROWSER_REQUEST_RULES_EVIDENCE_SCHEMA,
      rules_schema: BROWSER_REQUEST_RULES_SCHEMA,
      applies_to: this.rules.applies_to,
      default: this.rules.default,
      allow_mutation: this.allowMutation,
      decisions: [...this.decisions],
      decisions_truncated: this.truncated,
      counts: this.countSummary(),
    }
  }

  countSummary(): Record<string, BrowserRequestRuleCount> {
    return Object.fromEntries(Object.entries(this.counts).map(([rule, count]) => [rule, { ...count }]))
  }

  private record(url: string, outcome: BrowserRequestRuleOutcome): void {
    const rule = outcome.rule ?? BROWSER_REQUEST_RULES_DEFAULT_RULE
    const count = this.counts[rule] ??= { allowed: 0, blocked: 0 }
    if (outcome.decision === "allow") count.allowed += 1
    else if (outcome.decision === "fulfill") count.fulfilled = (count.fulfilled ?? 0) + 1
    else count.blocked += 1
    if (this.decisions.length >= MAX_RECORDED_DECISIONS) {
      this.truncated = true
      return
    }
    this.decisions.push({ method: outcome.method, effective_method: outcome.effective_method, url: redactRequestRuleUrl(url), rule, decision: outcome.decision })
  }
}

/** What the rules did to a routed request they stopped. */
export interface BrowserRequestRuleAction {
  decision: "block" | "fulfill"
  rule: string
  /** The status a fulfilled request was answered with. */
  status?: number
}

/**
 * Decides one routed request and acts on it: aborts it when blocked, answers it
 * with the rule's canned response when fulfilled. Returns what it did, or null
 * when the request goes on.
 */
export async function applyBrowserRequestRulesToRoute(engine: BrowserRequestRulesEngine, route: Route, request: Request = route.request(), beforeAction?: (action: BrowserRequestRuleAction) => void): Promise<BrowserRequestRuleAction | null> {
  if (!/^https?:/i.test(request.url())) return null
  const outcome = engine.decide({ method: request.method(), url: request.url(), headers: request.headers(), body: requestBody(request) })
  if (outcome.decision === "allow") return null
  const rule = outcome.rule ?? BROWSER_REQUEST_RULES_DEFAULT_RULE
  if (outcome.decision === "fulfill" && outcome.response) {
    const action: BrowserRequestRuleAction = { decision: "fulfill", rule, status: outcome.response.status }
    beforeAction?.(action)
    await route.fulfill({ status: outcome.response.status, headers: { ...corsHeaders(request), ...outcome.response.headers }, contentType: outcome.response.content_type, body: outcome.response.body }).catch(() => undefined)
    return action
  }
  const action: BrowserRequestRuleAction = { decision: "block", rule }
  beforeAction?.(action)
  await route.abort("blockedbyclient").catch(() => undefined)
  return action
}

function requestBody(request: Request): string | null {
  try {
    return request.postData()
  } catch {
    // A binary body that is not valid text: no body rule can match it.
    return null
  }
}

/** A canned answer to a cross-origin request must pass CORS the way the real one would. */
function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers().origin
  if (!origin || origin === "null") return {}
  try {
    if (new URL(origin).origin === new URL(request.url()).origin) return {}
  } catch {
    return {}
  }
  return { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" }
}

/**
 * Installs the rules as a context route. Register it after other routing so it
 * runs first; allowed requests fall back to the existing network policy. The
 * returned function removes the route (for contexts reused across runs).
 */
export async function installBrowserRequestRules(context: BrowserContext, engine: BrowserRequestRulesEngine): Promise<() => Promise<void>> {
  const handler = async (route: Route) => {
    if (await applyBrowserRequestRulesToRoute(engine, route) !== null) return
    await route.fallback().catch(() => undefined)
  }
  await context.route("**/*", handler)
  return async () => { await context.unroute("**/*", handler).catch(() => undefined) }
}

/** Compact browser-actions summary of a rules evidence document. */
export function browserRequestRulesSummary(evidence: BrowserRequestRulesEvidence, artifact = "files/browser/request-rules.json"): BrowserRequestRulesSummary {
  const totals = Object.values(evidence.counts).reduce<{ allowed: number; blocked: number; fulfilled: number }>((sum, count) => ({ allowed: sum.allowed + count.allowed, blocked: sum.blocked + count.blocked, fulfilled: sum.fulfilled + (count.fulfilled ?? 0) }), { allowed: 0, blocked: 0, fulfilled: 0 })
  return { appliesTo: evidence.applies_to, default: evidence.default, allowMutation: evidence.allow_mutation, ...totals, counts: evidence.counts, artifact }
}

/** Drops credentials, query values, and fragments; keeps query parameter names. */
export function redactRequestRuleUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return parsed.protocol
    const names = [...new Set([...parsed.searchParams.keys()])]
    return `${parsed.origin}${parsed.pathname}${names.length > 0 ? `?${names.map((name) => `${encodeURIComponent(name)}=[redacted]`).join("&")}` : ""}`
  } catch {
    return "[invalid-url]"
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringList(value: unknown, path: string, issue: (path: string, message: string) => void): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    issue(path, "must be an array of non-empty strings")
    return []
  }
  return value.map((entry: string) => entry.trim())
}
