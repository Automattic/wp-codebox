import { BROWSER_API_REQUEST_DEFAULT_MAX_BODY_BYTES, BROWSER_API_REQUEST_MAX_BODY_BYTES, REDACTED_VALUE, redactString, type BrowserInteractionStep } from "@automattic/wp-codebox-core"
import type { APIRequestContext } from "playwright"
import type { BrowserProbeNetworkRecord } from "./browser-artifacts.js"
import { redactBrowserNetworkUrl } from "./browser-metrics.js"
import type { BrowserPreviewNetworkPolicy } from "./browser-preview-routing.js"

/**
 * Read-only `apiRequest` browser step (GET/HEAD only).
 *
 * The request goes through the browser context's APIRequestContext, so it
 * carries the session's cookies without running any page JavaScript. The
 * response is reduced to allowlisted headers and a redacted, bounded body.
 */

export type BrowserApiRequestMethod = "GET" | "HEAD"

export interface BrowserApiRequestResult {
  /** Caller label from the step's `as`. */
  as?: string
  method: BrowserApiRequestMethod
  /** Requested URL with query values and fragments redacted. */
  url: string
  status: number
  statusText?: string
  /** HTTP-level success (2xx). For `http_envelope=1` responses also read `envelopeStatus`. */
  ok: boolean
  /** Allowlisted, non-secret response headers (lowercase names). */
  headers: Record<string, string>
  /** Parsed JSON (redacted) when it fits, otherwise redacted text; `null` for HEAD, empty, or binary bodies. */
  body: unknown
  bodyEncoding: "json" | "text" | "none"
  /** Raw response body size in bytes. */
  bodyBytes: number
  bodyTruncated: boolean
  /** Inner status of a WordPress.com `http_envelope=1` response (`{ code, headers, body }`). */
  envelopeStatus?: number
  durationMs: number
}

export interface BrowserApiRequestHostDecision {
  allowed: boolean
  url?: string
  host?: string
  reason: "first-party-host" | "declared-allow-host" | "declared-navigation-host" | "declared-block-host" | "routed-host-unsupported" | "host-not-allowed" | "url-invalid" | "protocol-not-http"
}

/** Checks a URL against the session's network host policy. The policy's mode does not widen it: hosts must be first-party or declared. */
export type BrowserApiRequestHostPolicy = (url: string) => BrowserApiRequestHostDecision

/** Response headers that may be returned. Cookies, auth, and anything not listed are dropped. */
export const BROWSER_API_REQUEST_HEADER_ALLOWLIST = [
  "age",
  "allow",
  "cache-control",
  "content-encoding",
  "content-language",
  "content-length",
  "content-type",
  "date",
  "etag",
  "expires",
  "last-modified",
  "link",
  "location",
  "retry-after",
  "vary",
  "x-wp-total",
  "x-wp-totalpages",
] as const

const URL_HEADERS = new Set(["link", "location"])
const MAX_JSON_PARSE_BYTES = 8 * 1024 * 1024
const MAX_HEADER_VALUE_CHARS = 1_000

export function browserApiRequestHostDecision(rawUrl: string, baseUrl: string, policy: Pick<BrowserPreviewNetworkPolicy, "allowHosts" | "navigateHosts" | "blockHosts" | "routeHosts" | "firstPartyHosts">): BrowserApiRequestHostDecision {
  let url: URL
  try {
    url = new URL(rawUrl, baseUrl)
  } catch {
    return { allowed: false, reason: "url-invalid" }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { allowed: false, reason: "protocol-not-http" }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")
  const evidence = { url: url.toString(), host }
  if (policy.blockHosts.has(host)) return { ...evidence, allowed: false, reason: "declared-block-host" }
  if (policy.firstPartyHosts.has(host)) return { ...evidence, allowed: true, reason: "first-party-host" }
  // Routed hosts are rewritten by browser route handlers, which API requests bypass.
  if (policy.routeHosts.has(host)) return { ...evidence, allowed: false, reason: "routed-host-unsupported" }
  if (policy.allowHosts.has(host)) return { ...evidence, allowed: true, reason: "declared-allow-host" }
  if (policy.navigateHosts.has(host)) return { ...evidence, allowed: true, reason: "declared-navigation-host" }
  return { ...evidence, allowed: false, reason: "host-not-allowed" }
}

export function browserApiRequestMethod(step: BrowserInteractionStep): BrowserApiRequestMethod {
  const method = (step.method ?? "GET").toUpperCase()
  if (method !== "GET" && method !== "HEAD") throw new Error(`wordpress.browser-actions apiRequest is read-only; method ${method} is not allowed`)
  return method
}

export async function executeBrowserApiRequest(request: APIRequestContext, step: BrowserInteractionStep, timeout: number, hostPolicy: BrowserApiRequestHostPolicy | undefined): Promise<BrowserApiRequestResult> {
  if (!hostPolicy) throw new Error("wordpress.browser-actions apiRequest requires a browser session network host policy")
  const method = browserApiRequestMethod(step)
  const decision = hostPolicy(String(step.url ?? "").trim())
  if (!decision.allowed || !decision.url) throw new Error(`wordpress.browser-actions apiRequest host is not allowed (${decision.reason})`)
  const startedMs = Date.now()
  // Redirects are not followed: a redirect could leave the allowed hosts.
  const response = await request.fetch(decision.url, { method, timeout, maxRedirects: 0, failOnStatusCode: false })
  try {
    const body = method === "HEAD" ? Buffer.alloc(0) : await response.body()
    return browserApiRequestResult({
      as: step.as,
      method,
      url: decision.url,
      status: response.status(),
      statusText: response.statusText(),
      headers: response.headersArray(),
      body,
      maxBodyBytes: step.maxBodyBytes,
      durationMs: Date.now() - startedMs,
    })
  } finally {
    await response.dispose().catch(() => undefined)
  }
}

export interface BrowserApiRequestRawResponse {
  as?: string
  method: BrowserApiRequestMethod
  url: string
  status: number
  statusText?: string
  headers: Array<{ name: string; value: string }>
  body: Buffer
  maxBodyBytes?: number
  durationMs: number
}

/** Reduces a raw response to the step output. Pure, so redaction and truncation are unit-testable. */
export function browserApiRequestResult(raw: BrowserApiRequestRawResponse): BrowserApiRequestResult {
  const maxBodyBytes = Math.min(Math.max(1, Math.floor(raw.maxBodyBytes ?? BROWSER_API_REQUEST_DEFAULT_MAX_BODY_BYTES)), BROWSER_API_REQUEST_MAX_BODY_BYTES)
  const headers = browserApiRequestHeaders(raw.headers)
  const contentType = headers["content-type"] ?? ""
  const bodyBytes = raw.body.length
  const base = {
    ...(typeof raw.as === "string" ? { as: raw.as } : {}),
    method: raw.method,
    url: redactBrowserNetworkUrl(raw.url),
    status: raw.status,
    ...(raw.statusText ? { statusText: raw.statusText } : {}),
    ok: raw.status >= 200 && raw.status < 300,
    headers,
  }
  const result = (body: unknown, bodyEncoding: BrowserApiRequestResult["bodyEncoding"], bodyTruncated: boolean, envelopeStatus?: number): BrowserApiRequestResult => ({
    ...base,
    body,
    bodyEncoding,
    bodyBytes,
    bodyTruncated,
    ...(envelopeStatus !== undefined ? { envelopeStatus } : {}),
    durationMs: raw.durationMs,
  })

  if (bodyBytes === 0) return result(null, "none", false)
  if (!isTextContentType(contentType)) return result(null, "none", true)

  const text = raw.body.toString("utf8")
  const parsed = bodyBytes <= MAX_JSON_PARSE_BYTES && looksLikeJson(contentType, text) ? parseJson(text) : undefined
  if (parsed !== undefined) {
    const envelope = isHttpEnvelopeRequest(raw.url) ? httpEnvelope(parsed.value) : undefined
    const redacted = redactBrowserApiRequestJson(envelope ? { ...envelope, headers: browserApiRequestEnvelopeHeaders(envelope.headers) } : parsed.value)
    const serialized = JSON.stringify(redacted)
    if (Buffer.byteLength(serialized) <= maxBodyBytes) return result(redacted, "json", false, envelope?.code)
    return result(truncateUtf8(serialized, maxBodyBytes), "text", true, envelope?.code)
  }
  const redactedText = redactString(text)
  const truncated = truncateUtf8(redactedText, maxBodyBytes)
  return result(truncated, "text", truncated.length < redactedText.length)
}

export function browserApiRequestHeaders(headers: Array<{ name: string; value: string }>): Record<string, string> {
  const allowed = new Set<string>(BROWSER_API_REQUEST_HEADER_ALLOWLIST)
  const result: Record<string, string> = {}
  for (const { name, value } of headers) {
    const key = name.toLowerCase()
    if (!allowed.has(key) || typeof value !== "string") continue
    const safe = URL_HEADERS.has(key) ? redactBrowserNetworkUrl(value) : redactString(value)
    const joined = result[key] === undefined ? safe : `${result[key]}, ${safe}`
    result[key] = joined.length > MAX_HEADER_VALUE_CHARS ? `${joined.slice(0, MAX_HEADER_VALUE_CHARS)}…` : joined
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)))
}

/** Secret-looking JSON keys: token, nonce, password, secret, cookie, authorization, credential, and `key`/`*_key`/`*Key`. */
export function isBrowserApiRequestSensitiveKey(key: string): boolean {
  if (/(?:token|nonce|passw(?:or)?d|secret|cookie|authorization|credential)/i.test(key)) return true
  return /^key$/i.test(key) || /[_-]key$/i.test(key) || /[a-z0-9]Key$/.test(key) || /^api[_-]?key/i.test(key)
}

export function redactBrowserApiRequestJson(value: unknown, key = ""): unknown {
  if (key && isBrowserApiRequestSensitiveKey(key)) return REDACTED_VALUE
  if (Array.isArray(value)) return value.map((entry) => redactBrowserApiRequestJson(entry))
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [entryKey, redactBrowserApiRequestJson(entryValue, entryKey)]))
  }
  if (typeof value === "string") return redactString(value)
  return value
}

/** Network log entry for a completed API request, marked with `resourceType: "apiRequest"`. */
export function browserApiRequestNetworkRecord(result: BrowserApiRequestResult, startedAtMs: number): BrowserProbeNetworkRecord & { apiRequest: { as?: string; envelopeStatus?: number; bodyTruncated: boolean } } {
  return {
    type: "response",
    url: result.url,
    method: result.method,
    resourceType: "apiRequest",
    timestamp: new Date(startedAtMs + result.durationMs).toISOString(),
    status: result.status,
    ...(result.statusText ? { statusText: result.statusText } : {}),
    ok: result.ok,
    contentType: result.headers["content-type"] ?? null,
    timing: { startTime: startedAtMs, responseEnd: result.durationMs },
    responseBodySize: result.bodyBytes,
    apiRequest: {
      ...(result.as !== undefined ? { as: result.as } : {}),
      ...(result.envelopeStatus !== undefined ? { envelopeStatus: result.envelopeStatus } : {}),
      bodyTruncated: result.bodyTruncated,
    },
  }
}

function browserApiRequestEnvelopeHeaders(headers: unknown): unknown {
  if (!Array.isArray(headers)) return headers
  const pairs = headers.filter((entry): entry is { name: string; value: unknown } => Boolean(entry) && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string")
  const allowed = new Set<string>(BROWSER_API_REQUEST_HEADER_ALLOWLIST)
  return pairs.filter(({ name }) => allowed.has(name.toLowerCase())).map(({ name, value }) => ({ name, value: typeof value === "string" ? (URL_HEADERS.has(name.toLowerCase()) ? redactBrowserNetworkUrl(value) : redactString(value)) : value }))
}

function isHttpEnvelopeRequest(url: string): boolean {
  try {
    const value = new URL(url).searchParams.get("http_envelope")
    return value === "1" || value === "true"
  } catch {
    return false
  }
}

function httpEnvelope(value: unknown): { code: number; headers: unknown; body: unknown } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.code !== "number" || !Number.isInteger(record.code) || !("body" in record)) return undefined
  return { ...record, code: record.code, headers: record.headers, body: record.body }
}

function isTextContentType(contentType: string): boolean {
  if (!contentType) return true
  return /^text\/|[/+](?:json|xml|javascript|x-www-form-urlencoded)\b/i.test(contentType)
}

function looksLikeJson(contentType: string, text: string): boolean {
  return /[/+]json\b/i.test(contentType) || /^\s*[[{]/.test(text)
}

function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text
  let end = Math.min(text.length, maxBytes)
  while (end > 0 && Buffer.byteLength(text.slice(0, end)) > maxBytes) end--
  // Do not split a surrogate pair.
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--
  return text.slice(0, end)
}
