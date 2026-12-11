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

export type BrowserRequestRuleDecision = "allow" | "block"

export interface BrowserRequestRule {
  id: string
  /** Uppercased HTTP methods. Absent means any method. */
  methods?: string[]
  /** Exact host (optionally host:port) or a `*.` suffix glob matching subdomains. Absent means any host. */
  host?: string
  /** Regex source matched against pathname plus search. Absent means any path. */
  path?: string
  decision: BrowserRequestRuleDecision
}

export interface BrowserRequestRules {
  schema: typeof BROWSER_REQUEST_RULES_SCHEMA
  applies_to: "non-safe" | "all"
  default: BrowserRequestRuleDecision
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
const RULE_KEYS = new Set(["id", "methods", "host", "path", "decision"])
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
      if (raw.decision !== "allow" && raw.decision !== "block") issue(`${at}.decision`, "must be allow or block")
      const rule: BrowserRequestRule = { id: String(id ?? ""), decision: raw.decision as BrowserRequestRuleDecision }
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
      if (raw.path !== undefined) {
        if (typeof raw.path !== "string") {
          issue(`${at}.path`, "must be a regex string")
        } else {
          try {
            new RegExp(raw.path)
            rule.path = raw.path
          } catch (error) {
            issue(`${at}.path`, `invalid regex: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      rules.push(rule)
    })
  }

  if (issues.length > 0) throw new BrowserRequestRulesValidationError(issues, source)
  return {
    schema: BROWSER_REQUEST_RULES_SCHEMA,
    applies_to: appliesTo as BrowserRequestRules["applies_to"],
    default: fallback as BrowserRequestRuleDecision,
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
}

export interface BrowserRequestRuleOutcome {
  /** True when the rules were evaluated (false for safe methods under applies_to non-safe). */
  evaluated: boolean
  method: string
  effective_method: string
  rule?: string
  decision: BrowserRequestRuleDecision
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
    if (ruleMatches(rule, effectiveMethod, url)) return { evaluated: true, method, effective_method: effectiveMethod, rule: rule.id, decision: rule.decision }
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

function ruleMatches(rule: BrowserRequestRule, method: string, url: URL | undefined): boolean {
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
  return true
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
  default: BrowserRequestRuleDecision
  allow_mutation: boolean
  decisions: BrowserRequestRuleDecisionRecord[]
  decisions_truncated: boolean
  /** Per rule id (or `default` / `allow-mutation`): allowed and blocked request counts. */
  counts: Record<string, { allowed: number; blocked: number }>
}

/**
 * Applies rules to live requests and records every decision. Without
 * `allowMutation`, non-safe requests are blocked before the rules run.
 */
export class BrowserRequestRulesEngine {
  private readonly decisions: BrowserRequestRuleDecisionRecord[] = []
  private readonly counts: Record<string, { allowed: number; blocked: number }> = {}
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

  countSummary(): Record<string, { allowed: number; blocked: number }> {
    return Object.fromEntries(Object.entries(this.counts).map(([rule, count]) => [rule, { ...count }]))
  }

  private record(url: string, outcome: BrowserRequestRuleOutcome): void {
    const rule = outcome.rule ?? BROWSER_REQUEST_RULES_DEFAULT_RULE
    const count = this.counts[rule] ??= { allowed: 0, blocked: 0 }
    if (outcome.decision === "allow") count.allowed += 1
    else count.blocked += 1
    if (this.decisions.length >= MAX_RECORDED_DECISIONS) {
      this.truncated = true
      return
    }
    this.decisions.push({ method: outcome.method, effective_method: outcome.effective_method, url: redactRequestRuleUrl(url), rule, decision: outcome.decision })
  }
}

/** Decides one request without touching it; returns the id of the rule that blocks it, or null. */
export function browserRequestRuleBlock(engine: BrowserRequestRulesEngine, request: Request): string | null {
  if (!/^https?:/i.test(request.url())) return null
  const outcome = engine.decide({ method: request.method(), url: request.url(), headers: request.headers() })
  return outcome.decision === "block" ? outcome.rule ?? BROWSER_REQUEST_RULES_DEFAULT_RULE : null
}

/** Decides one routed request; aborts it when blocked and returns true. */
export async function applyBrowserRequestRulesToRoute(engine: BrowserRequestRulesEngine, route: Route, request: Request = route.request()): Promise<boolean> {
  if (browserRequestRuleBlock(engine, request) === null) return false
  await route.abort("blockedbyclient").catch(() => undefined)
  return true
}

/**
 * Installs the rules as a context route. Register it after other routing so it
 * runs first; allowed requests fall back to the existing network policy. The
 * returned function removes the route (for contexts reused across runs).
 */
export async function installBrowserRequestRules(context: BrowserContext, engine: BrowserRequestRulesEngine): Promise<() => Promise<void>> {
  const handler = async (route: Route) => {
    if (await applyBrowserRequestRulesToRoute(engine, route)) return
    await route.fallback().catch(() => undefined)
  }
  await context.route("**/*", handler)
  return async () => { await context.unroute("**/*", handler).catch(() => undefined) }
}

/** Compact browser-actions summary of a rules evidence document. */
export function browserRequestRulesSummary(evidence: BrowserRequestRulesEvidence, artifact = "files/browser/request-rules.json"): BrowserRequestRulesSummary {
  const totals = Object.values(evidence.counts).reduce((sum, count) => ({ allowed: sum.allowed + count.allowed, blocked: sum.blocked + count.blocked }), { allowed: 0, blocked: 0 })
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
