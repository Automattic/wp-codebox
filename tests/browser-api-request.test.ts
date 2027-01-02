import assert from "node:assert/strict"
import { test } from "node:test"

import { validateBrowserInteractionScript } from "../packages/runtime-core/src/index.js"
import { browserApiRequestHostDecision, browserApiRequestNetworkRecord, browserApiRequestResult, isBrowserApiRequestSensitiveKey } from "../packages/runtime-playground/src/browser-api-request.js"
import { browserSessionStepClass } from "../packages/runtime-playground/src/browser-session-contract.js"

const policy = {
  allowHosts: new Set(["public-api.wordpress.com"]),
  navigateHosts: new Set(["wordpress.com"]),
  blockHosts: new Set(["blocked.example"]),
  routeHosts: new Set(["routed.example"]),
  firstPartyHosts: new Set(["site.example"]),
}

function raw(overrides: Partial<Parameters<typeof browserApiRequestResult>[0]> = {}): Parameters<typeof browserApiRequestResult>[0] {
  return { method: "GET", url: "https://site.example/wp-json/x", status: 200, statusText: "OK", headers: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from("{}"), durationMs: 5, ...overrides }
}

test("apiRequest steps validate as read-only GET/HEAD with bounded options", () => {
  assert.equal(validateBrowserInteractionScript([{ kind: "apiRequest", url: "https://public-api.wordpress.com/rest/v1.1/me" }]).valid, true)
  assert.equal(validateBrowserInteractionScript([{ kind: "apiRequest", url: "/wp-json/", method: "HEAD", maxBodyBytes: 1024, as: "root" }]).valid, true)
  const invalid = validateBrowserInteractionScript([
    { kind: "apiRequest" },
    { kind: "apiRequest", url: "https://site.example/", method: "POST" },
    { kind: "apiRequest", url: "javascript:alert(1)" },
    { kind: "apiRequest", url: "/", maxBodyBytes: 0 },
    { kind: "apiRequest", url: "/", maxBodyBytes: 2 * 1024 * 1024 },
    { kind: "apiRequest", url: "/", as: "" },
  ])
  assert.deepEqual(invalid.issues.map((issue) => issue.index), [0, 1, 2, 3, 4, 5])
  assert.match(invalid.issues[1].message, /GET or HEAD/)
  assert.equal(browserSessionStepClass("apiRequest"), "api-request")
})

test("apiRequest hosts must be first-party or declared; the network mode never widens them", () => {
  const decide = (url: string) => browserApiRequestHostDecision(url, "https://site.example/page", policy)
  assert.deepEqual([decide("/wp-json/").allowed, decide("/wp-json/").reason], [true, "first-party-host"])
  assert.equal(decide("https://public-api.wordpress.com/rest/v1.1/sites/x").reason, "declared-allow-host")
  assert.equal(decide("https://wordpress.com/me").reason, "declared-navigation-host")
  for (const [url, reason] of [["https://blocked.example/", "declared-block-host"], ["https://routed.example/", "routed-host-unsupported"], ["https://elsewhere.example/", "host-not-allowed"], ["ftp://site.example/", "protocol-not-http"]]) {
    const decision = decide(url)
    assert.equal(decision.allowed, false, url)
    assert.equal(decision.reason, reason, url)
  }
})

test("apiRequest output keeps only allowlisted headers and redacts secret JSON keys", () => {
  const result = browserApiRequestResult(raw({
    as: "me",
    url: "https://site.example/wp-json/me?_wpnonce=abc123&context=edit",
    headers: [
      { name: "Content-Type", value: "application/json; charset=UTF-8" },
      { name: "Set-Cookie", value: "wordpress_logged_in=secret" },
      { name: "Authorization", value: "Bearer secret" },
      { name: "X-WP-Nonce", value: "abc123" },
      { name: "X-WP-Total", value: "3" },
      { name: "Location", value: "https://site.example/next?token=abc" },
    ],
    body: Buffer.from(JSON.stringify({ id: 7, name: "Ada", token: "tok-1", nested: { api_key: "k", apiKey: "k", key: "k", monkey: "banana", password: "p", wp_nonce: "n", cookie: "c" }, list: [{ secret: "s" }] })),
  }))
  assert.equal(result.as, "me")
  assert.equal(result.ok, true)
  assert.doesNotMatch(result.url, /abc123/)
  assert.deepEqual(Object.keys(result.headers), ["content-type", "location", "x-wp-total"])
  assert.doesNotMatch(JSON.stringify(result.headers), /secret|abc123|abc\b/)
  assert.equal(result.bodyEncoding, "json")
  assert.equal(result.bodyTruncated, false)
  assert.deepEqual(result.body, { id: 7, name: "Ada", token: "[redacted]", nested: { api_key: "[redacted]", apiKey: "[redacted]", key: "[redacted]", monkey: "banana", password: "[redacted]", wp_nonce: "[redacted]", cookie: "[redacted]" }, list: [{ secret: "[redacted]" }] })
  assert.equal(isBrowserApiRequestSensitiveKey("blog_id"), false)
  assert.equal(isBrowserApiRequestSensitiveKey("code"), false, "the http_envelope code must survive")
})

test("http_envelope=1 responses expose envelopeStatus and filter envelope headers", () => {
  const envelope = { code: 404, headers: [{ name: "Content-Type", value: "application/json" }, { name: "Set-Cookie", value: "x=secret" }], body: { error: "unknown_blog", message: "Unknown blog" } }
  const result = browserApiRequestResult(raw({ url: "https://public-api.wordpress.com/rest/v1.1/sites/missing.example?http_envelope=1", body: Buffer.from(JSON.stringify(envelope)) }))
  assert.equal(result.status, 200)
  assert.equal(result.ok, true)
  assert.equal(result.envelopeStatus, 404)
  assert.deepEqual(result.body, { code: 404, headers: [{ name: "Content-Type", value: "application/json" }], body: { error: "unknown_blog", message: "Unknown blog" } })
  assert.equal(browserApiRequestResult(raw({ body: Buffer.from(JSON.stringify(envelope)) })).envelopeStatus, undefined, "only http_envelope requests are unwrapped")
})

test("apiRequest bodies are truncated to maxBodyBytes after redaction; HEAD and binary bodies are omitted", () => {
  const big = browserApiRequestResult(raw({ maxBodyBytes: 64, body: Buffer.from(JSON.stringify({ token: "x".repeat(500), items: Array.from({ length: 50 }, (_, i) => i) })) }))
  assert.equal(big.bodyTruncated, true)
  assert.equal(big.bodyEncoding, "text")
  assert.ok(Buffer.byteLength(String(big.body)) <= 64)
  assert.doesNotMatch(String(big.body), /xxxx/)
  const text = browserApiRequestResult(raw({ maxBodyBytes: 10, headers: [{ name: "content-type", value: "text/plain" }], body: Buffer.from("é".repeat(20)) }))
  assert.equal(text.bodyTruncated, true)
  assert.equal(text.body, "é".repeat(5))
  const head = browserApiRequestResult(raw({ method: "HEAD", body: Buffer.alloc(0) }))
  assert.deepEqual([head.body, head.bodyEncoding, head.bodyTruncated], [null, "none", false])
  const binary = browserApiRequestResult(raw({ headers: [{ name: "content-type", value: "image/png" }], body: Buffer.from([1, 2, 3]) }))
  assert.deepEqual([binary.body, binary.bodyEncoding, binary.bodyBytes, binary.bodyTruncated], [null, "none", 3, true])
})

test("apiRequest network records are marked and carry envelopeStatus", () => {
  const result = browserApiRequestResult(raw({ as: "lookup", url: "https://public-api.wordpress.com/rest/v1.1/sites/x?http_envelope=1", body: Buffer.from(JSON.stringify({ code: 403, headers: [], body: {} })) }))
  const record = browserApiRequestNetworkRecord(result, Date.parse("2026-01-01T00:00:00.000Z"))
  assert.equal(record.type, "response")
  assert.equal(record.resourceType, "apiRequest")
  assert.equal(record.status, 200)
  assert.deepEqual(record.apiRequest, { as: "lookup", envelopeStatus: 403, bodyTruncated: false })
  assert.doesNotMatch(record.url, /http_envelope=1/)
})
