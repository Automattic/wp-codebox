import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import {
  BrowserNetworkBodyCapture,
  browserHttpEnvelopeRequested,
  browserHttpEnvelopeStatus,
  browserIdentifyingResponseHeaders,
  browserNetworkRecordFailed,
  compileBrowserBodyUrlPattern,
  redactBrowserCapturedBody,
} from "../packages/runtime-playground/src/browser-network-capture.js"
import { browserSessionNetworkLogPage } from "../packages/runtime-playground/src/browser-session-capture.js"
import type { BrowserProbeNetworkRecord } from "../packages/runtime-playground/src/browser-artifacts.js"

const envelopeUrl = "https://public-api.wordpress.com/rest/v1.1/sites/example.wordpress.com?http_envelope=1&_envelope=1"
const envelopeBody = JSON.stringify({ code: 404, headers: [{ name: "Content-Type", value: "application/json" }, { name: "Set-Cookie", value: "wordpress_logged_in=private-cookie" }], body: { error: "unknown_blog", message: "Unknown blog", access_token: "private-token" } })

function candidate(overrides: Partial<{ url: string; resourceType: string; status: number; contentType: string; body: string }> = {}) {
  let reads = 0
  const value = {
    url: overrides.url ?? "https://example.test/wp-json/wp/v2/posts",
    resourceType: overrides.resourceType ?? "fetch",
    status: overrides.status ?? 500,
    contentType: overrides.contentType ?? "application/json",
    text: async () => {
      reads++
      return overrides.body ?? JSON.stringify({ code: "rest_error", message: "Boom", nonce: "private-nonce" })
    },
  }
  return { value, reads: () => reads }
}

test("identifying response headers are allowlisted and never include cookies or auth", () => {
  const headers = browserIdentifyingResponseHeaders({
    "x-ac": "3.dca _dca MISS",
    "Server-Timing": "a8c-cdn, dc;desc=dca",
    "x-request-id": "abc",
    "x-wpcom-request-id": "def",
    "x-calypso-request-id": "ghi",
    "cf-ray": "123-IAD",
    "x-cache": "HIT",
    age: "12",
    via: "1.1 varnish",
    "set-cookie": "wordpress_logged_in=private-cookie",
    cookie: "private-cookie",
    authorization: "Bearer private-token",
    "x-nananana": "batcache",
    "content-type": "application/json",
  })
  assert.deepEqual(headers, {
    age: "12",
    "cf-ray": "123-IAD",
    "server-timing": "a8c-cdn, dc;desc=dca",
    via: "1.1 varnish",
    "x-ac": "3.dca _dca MISS",
    "x-cache": "HIT",
    "x-calypso-request-id": "ghi",
    "x-request-id": "abc",
    "x-wpcom-request-id": "def",
  })
  assert.equal(browserIdentifyingResponseHeaders({ "content-type": "text/html", "set-cookie": "a=b" }), undefined)
})

test("http_envelope detection reads the wrapped status", () => {
  assert.equal(browserHttpEnvelopeRequested(envelopeUrl), true)
  assert.equal(browserHttpEnvelopeRequested("https://public-api.wordpress.com/rest/v1.1/me"), false)
  assert.equal(browserHttpEnvelopeStatus(envelopeBody), 404)
  assert.equal(browserHttpEnvelopeStatus(JSON.stringify({ code: 200, headers: [], body: {} })), 200)
  assert.equal(browserHttpEnvelopeStatus(JSON.stringify({ code: "rest_error", message: "x" })), undefined)
  assert.equal(browserHttpEnvelopeStatus("<html>"), undefined)
})

test("captured JSON bodies drop secret-looking keys and cookie header values", () => {
  const redacted = JSON.parse(redactBrowserCapturedBody(envelopeBody))
  assert.equal(redacted.code, 404)
  assert.equal(redacted.body.error, "unknown_blog")
  assert.equal(redacted.body.access_token, "[redacted]")
  assert.equal(redacted.headers[0].value, "application/json")
  assert.equal(redacted.headers[1].value, "[redacted]")
  const nested = JSON.parse(redactBrowserCapturedBody(JSON.stringify({ data: { _wpnonce: "n", api_key: "k", password: "p", secret: "s", Authorization: "a", session_cookie: "c", keep: "visible" } })))
  assert.deepEqual(nested.data, { _wpnonce: "[redacted]", api_key: "[redacted]", password: "[redacted]", secret: "[redacted]", Authorization: "[redacted]", session_cookie: "[redacted]", keep: "visible" })
  assert.doesNotMatch(redactBrowserCapturedBody("Error: token=private-token-value"), /private-token-value/)
})

test("URL patterns accept globs, substrings, and /regex/", () => {
  assert.ok(compileBrowserBodyUrlPattern("*/rest/v1.1/sites/*").test(envelopeUrl))
  assert.ok(compileBrowserBodyUrlPattern("/rest/v1.1/sites/").test(envelopeUrl))
  assert.ok(compileBrowserBodyUrlPattern("/sites\\/[^/?]+\\?/i").test(envelopeUrl))
  assert.ok(!compileBrowserBodyUrlPattern("*/rest/v1.1/me").test(envelopeUrl))
  assert.throws(() => compileBrowserBodyUrlPattern("/(/"), /invalid capture body URL regex/)
  assert.throws(() => compileBrowserBodyUrlPattern(" "), /must not be empty/)
})

test("failed body capture records bounded previews for failures and envelope failures", async () => {
  const capture = new BrowserNetworkBodyCapture({ failed: true })
  const failed = await capture.capture(candidate().value)
  assert.match(failed.responseTextPreview ?? "", /"message":"Boom"/)
  assert.doesNotMatch(failed.responseTextPreview ?? "", /private-nonce/)
  assert.equal(failed.responseTextTruncated, false)
  assert.equal(failed.responseTextSha256, createHash("sha256").update(failed.responseTextPreview ?? "").digest("hex"))
  assert.equal(failed.envelopeStatus, undefined)

  const envelope = await capture.capture(candidate({ url: envelopeUrl, resourceType: "xhr", status: 200, body: envelopeBody }).value)
  assert.equal(envelope.envelopeStatus, 404)
  assert.match(envelope.responseTextPreview ?? "", /unknown_blog/)
  assert.doesNotMatch(envelope.responseTextPreview ?? "", /private-cookie|private-token/)

  const envelopeOk = await capture.capture(candidate({ url: envelopeUrl, resourceType: "xhr", status: 200, body: JSON.stringify({ code: 200, headers: [], body: { ID: 1 } }) }).value)
  assert.deepEqual(envelopeOk, { envelopeStatus: 200 })

  const ok = candidate({ status: 200 })
  assert.deepEqual(await capture.capture(ok.value), {})
  assert.equal(ok.reads(), 0, "successful non-envelope responses are not read")
  assert.deepEqual(await capture.capture(candidate({ resourceType: "script", status: 404 }).value), {}, "only xhr/fetch/document failures")
  assert.deepEqual(await capture.capture(candidate({ contentType: "image/png" }).value), {}, "text-like content types only")
})

test("URL patterns capture regardless of status and resource type", async () => {
  const capture = new BrowserNetworkBodyCapture({ urlPatterns: ["*/wp/v2/posts*"] })
  const matched = await capture.capture(candidate({ status: 200, resourceType: "other", body: "{\"ok\":true}" }).value)
  assert.equal(matched.responseTextPreview, "{\"ok\":true}")
  assert.deepEqual(await capture.capture(candidate({ url: "https://example.test/other" }).value), {}, "failed bodies stay off without --capture-failed-bodies")
})

test("previews are capped per record and per session", async () => {
  const capture = new BrowserNetworkBodyCapture({ failed: true, maxRecordChars: 10, maxTotalChars: 15 })
  const body = "x".repeat(40)
  const first = await capture.capture(candidate({ contentType: "text/plain", body }).value)
  assert.equal(first.responseTextPreview, "x".repeat(10))
  assert.equal(first.responseTextTruncated, true)
  assert.equal(first.responseTextSha256, createHash("sha256").update(body).digest("hex"))
  const second = await capture.capture(candidate({ contentType: "text/plain", body }).value)
  assert.equal(second.responseTextPreview, "x".repeat(5))
  assert.deepEqual(await capture.capture(candidate({ contentType: "text/plain", body }).value), { responseTextOmitted: "budget" })
})

test("network log pages records after a seq cursor", () => {
  const record = (seq: number, overrides: Partial<BrowserProbeNetworkRecord> = {}): BrowserProbeNetworkRecord => ({ seq, type: "response", url: `https://example.test/r${seq}`, method: "GET", resourceType: "fetch", status: 200, timestamp: "2026-01-01T00:00:00.000Z", ...overrides })
  const network = [record(1), record(2, { status: 500 }), record(3, { envelopeStatus: 403 }), record(4, { type: "requestfailed", status: undefined }), record(5, { url: "https://example.test/sites/a" })]
  assert.ok(browserNetworkRecordFailed(network[1]) && browserNetworkRecordFailed(network[2]) && browserNetworkRecordFailed(network[3]) && !browserNetworkRecordFailed(network[0]))

  const all = browserSessionNetworkLogPage(network)
  assert.deepEqual(all.records.map((entry) => entry.seq), [1, 2, 3, 4, 5])
  assert.deepEqual({ since: all.since, next_seq: all.next_seq, latest_seq: all.latest_seq, truncated: all.truncated }, { since: 0, next_seq: 5, latest_seq: 5, truncated: false })

  const failed = browserSessionNetworkLogPage(network, { since: 2, failedOnly: true })
  assert.deepEqual(failed.records.map((entry) => entry.seq), [3, 4])
  assert.equal(failed.next_seq, 5, "the cursor advances past scanned non-matching records")

  const page = browserSessionNetworkLogPage(network, { failedOnly: true, limit: 1 })
  assert.deepEqual(page.records.map((entry) => entry.seq), [2])
  assert.equal(page.truncated, true)
  assert.equal(page.next_seq, 2)
  const next = browserSessionNetworkLogPage(network, { failedOnly: true, limit: 1, since: page.next_seq })
  assert.deepEqual(next.records.map((entry) => entry.seq), [3])

  assert.deepEqual(browserSessionNetworkLogPage(network, { urlContains: "/sites/" }).records.map((entry) => entry.seq), [5])
  assert.deepEqual(browserSessionNetworkLogPage(network, { since: 5 }), { since: 5, next_seq: 5, latest_seq: 5, truncated: false, records: [] })
})
