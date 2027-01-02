import { createHash } from "node:crypto"
import { REDACTED_VALUE, redactString } from "@automattic/wp-codebox-core"
import type { BrowserProbeNetworkRecord } from "./browser-artifacts.js"

/** Per-record body preview cap, in characters of redacted text. */
export const BROWSER_NETWORK_BODY_MAX_RECORD_CHARS = 4096
/** Per-session budget for captured body previews, in characters of redacted text. */
export const BROWSER_NETWORK_BODY_MAX_TOTAL_CHARS = 256 * 1024

const MAX_HEADER_VALUE_CHARS = 512
const IDENTIFYING_RESPONSE_HEADERS = new Set(["x-ac", "server-timing", "x-request-id", "x-wpcom-request-id", "cf-ray", "x-cache", "age", "via"])
const NEVER_RECORDED_HEADERS = /^(?:authorization|proxy-authorization|cookie|set-cookie|set-cookie2|www-authenticate|proxy-authenticate)$/i
const TEXT_CONTENT_TYPE = /\b(?:html|json|javascript|text|xml)\b/i
const BODY_CAPTURE_RESOURCE_TYPES = new Set(["xhr", "fetch", "document"])
/** JSON keys whose values are replaced in captured bodies. */
const SECRET_JSON_KEY = /token|nonce|passw|secret|cookie|authorization|credential|session|key$/i
const STRING_REDACTION = { redactAllUrlQueryValues: true, redactUrlHash: true, redactQueryAssignments: true } as const

export type BrowserNetworkResponseHeaders = Record<string, string>

/**
 * Identifying response headers (edge, cache, and request ids) that let a
 * captured request be correlated with server logs. They are not secrets:
 * cookies and auth headers are never recorded.
 */
export function browserIdentifyingResponseHeaders(headers: Record<string, string>): BrowserNetworkResponseHeaders | undefined {
  const selected: BrowserNetworkResponseHeaders = {}
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase()
    if (NEVER_RECORDED_HEADERS.test(name)) continue
    if (!IDENTIFYING_RESPONSE_HEADERS.has(name) && !/^x-[a-z0-9-]*request-id$/.test(name)) continue
    selected[name] = boundedHeaderValue(redactString(String(value), STRING_REDACTION))
  }
  return Object.keys(selected).length > 0 ? Object.fromEntries(Object.entries(selected).sort(([a], [b]) => a.localeCompare(b))) : undefined
}

function boundedHeaderValue(value: string): string {
  return value.length > MAX_HEADER_VALUE_CHARS ? `${value.slice(0, MAX_HEADER_VALUE_CHARS)}…` : value
}

export interface BrowserNetworkBodyCaptureOptions {
  /** Capture bodies of failed xhr/fetch/document responses, including `http_envelope=1` failures. */
  failed?: boolean
  /** Glob (`*` wildcard) or `/regex/flags` patterns; matching responses are captured regardless of status. */
  urlPatterns?: readonly string[]
  maxRecordChars?: number
  maxTotalChars?: number
}

/** Compiles a `--capture-body-url` pattern: `/regex/flags`, or a glob where `*` matches any run of characters. */
export function compileBrowserBodyUrlPattern(pattern: string): RegExp {
  const trimmed = pattern.trim()
  if (!trimmed) throw new Error("capture body URL pattern must not be empty")
  const regex = /^\/(.+)\/([a-z]*)$/.exec(trimmed)
  if (regex) {
    try {
      return new RegExp(regex[1], regex[2])
    } catch (error) {
      throw new Error(`invalid capture body URL regex ${trimmed}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const escaped = trimmed.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  // A glob without a wildcard matches as a substring, so `/rest/v1.1/sites/` works.
  return trimmed.includes("*") ? new RegExp(`^${escaped}$`) : new RegExp(escaped)
}

/** WordPress.com API requests with `http_envelope=1` report failures as HTTP 200 with `{ code, headers, body }`. */
export function browserHttpEnvelopeRequested(url: string): boolean {
  try {
    const value = new URL(url).searchParams.get("http_envelope")
    return value === "1" || value === "true"
  } catch {
    return false
  }
}

/** The wrapped status of an `http_envelope=1` response body, when it has one. */
export function browserHttpEnvelopeStatus(body: string): number | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const { code } = parsed as { code?: unknown }
  const status = typeof code === "number" ? code : typeof code === "string" && /^\d{3}$/.test(code) ? Number(code) : undefined
  return status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 && "body" in parsed ? status : undefined
}

/**
 * Redacts a captured body. JSON bodies drop secret-looking keys (and the value
 * of `{ name, value }` header pairs whose name is a cookie or auth header);
 * every string still passes through the shared string redaction.
 */
export function redactBrowserCapturedBody(body: string): string {
  try {
    return JSON.stringify(redactCapturedJson(JSON.parse(body)))
  } catch {
    return redactString(body, STRING_REDACTION)
  }
}

function redactCapturedJson(value: unknown, key = ""): unknown {
  if (key && SECRET_JSON_KEY.test(key)) return REDACTED_VALUE
  if (Array.isArray(value)) return value.map((entry) => redactCapturedJson(entry))
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    const sensitivePair = typeof record.name === "string" && (NEVER_RECORDED_HEADERS.test(record.name) || SECRET_JSON_KEY.test(record.name))
    return Object.fromEntries(Object.entries(record).map(([entryKey, entryValue]) => [entryKey, sensitivePair && entryKey === "value" ? REDACTED_VALUE : redactCapturedJson(entryValue, entryKey)]))
  }
  return typeof value === "string" ? redactString(value, STRING_REDACTION) : value
}

export interface BrowserNetworkBodyCandidate {
  /** Unredacted request URL: envelope detection and URL patterns need the real query. */
  url: string
  resourceType: string
  status: number
  contentType: string
  text: () => Promise<string>
}

export type BrowserNetworkBodyFields = Pick<BrowserProbeNetworkRecord, "responseTextPreview" | "responseTextSha256" | "responseTextTruncated" | "responseTextOmitted" | "envelopeStatus">

/**
 * Session-scoped body capture. Bodies are read only for responses that can
 * qualify, previews are bounded per record, and the session stops capturing
 * once its total budget is spent (records then carry `responseTextOmitted`).
 */
export class BrowserNetworkBodyCapture {
  private readonly failed: boolean
  private readonly patterns: RegExp[]
  private readonly maxRecordChars: number
  private readonly maxTotalChars: number
  private used = 0

  constructor(options: BrowserNetworkBodyCaptureOptions) {
    this.failed = options.failed === true
    this.patterns = (options.urlPatterns ?? []).map(compileBrowserBodyUrlPattern)
    this.maxRecordChars = positiveInteger(options.maxRecordChars, BROWSER_NETWORK_BODY_MAX_RECORD_CHARS)
    this.maxTotalChars = positiveInteger(options.maxTotalChars, BROWSER_NETWORK_BODY_MAX_TOTAL_CHARS)
  }

  get capturesFailed(): boolean {
    return this.failed
  }

  get enabled(): boolean {
    return this.failed || this.patterns.length > 0
  }

  async capture(candidate: BrowserNetworkBodyCandidate): Promise<BrowserNetworkBodyFields> {
    const matched = this.patterns.some((pattern) => pattern.test(candidate.url))
    const failureCandidate = this.failed && BODY_CAPTURE_RESOURCE_TYPES.has(candidate.resourceType)
    const envelope = failureCandidate && candidate.status >= 200 && candidate.status < 300 && browserHttpEnvelopeRequested(candidate.url)
    if (!matched && !(failureCandidate && (candidate.status >= 400 || envelope))) return {}
    if (candidate.contentType && !TEXT_CONTENT_TYPE.test(candidate.contentType)) return {}
    // Once the budget is spent only envelope responses still need their body (to read the wrapped status).
    if (this.used >= this.maxTotalChars && !envelope) return { responseTextOmitted: "budget" }
    let body: string
    try {
      body = await candidate.text()
    } catch {
      return {}
    }
    const envelopeStatus = envelope ? browserHttpEnvelopeStatus(body) : undefined
    const envelopeFields = envelopeStatus === undefined ? {} : { envelopeStatus }
    if (!matched && candidate.status < 400 && !(envelopeStatus !== undefined && envelopeStatus >= 400)) return envelopeFields
    if (this.used >= this.maxTotalChars) return { ...envelopeFields, responseTextOmitted: "budget" }
    const sanitized = redactBrowserCapturedBody(body)
    const limit = Math.min(this.maxRecordChars, this.maxTotalChars - this.used)
    const preview = sanitized.length > limit ? sanitized.slice(0, limit) : sanitized
    this.used += preview.length
    return {
      ...envelopeFields,
      responseTextPreview: preview,
      responseTextSha256: createHash("sha256").update(sanitized).digest("hex"),
      responseTextTruncated: preview !== sanitized,
    }
  }
}

/** A record failed when the request did not complete, its status is >= 400, or its `http_envelope` status is >= 400. */
export function browserNetworkRecordFailed(record: Pick<BrowserProbeNetworkRecord, "type" | "status" | "envelopeStatus">): boolean {
  return record.type === "requestfailed" || (record.status ?? 0) >= 400 || (record.envelopeStatus ?? 0) >= 400
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback
}
