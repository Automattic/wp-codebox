import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import test from "node:test"
import type { Page } from "playwright"

import { validateBrowserInteractionScript } from "../packages/runtime-core/src/browser-interaction.js"
import { browserStepRecord } from "../packages/runtime-playground/src/browser-interactions.js"
import { executeBrowserObservationAssertion } from "../packages/runtime-playground/src/browser-observation-assertions.js"
import { attachBrowserCaptureListeners } from "../packages/runtime-playground/src/browser-capture-session.js"
import { createBrowserPreviewRouteTracker } from "../packages/runtime-playground/src/browser-preview-routing.js"
import { browserProbeAssertionsFromArgs, executeBrowserProbeAssertions } from "../packages/runtime-playground/src/browser-probe.js"
import type { BrowserProbeNetworkRecord } from "../packages/runtime-playground/src/browser-artifacts.js"

const valid = validateBrowserInteractionScript([
  { kind: "navigate", url: "/" },
  { kind: "assertObservation", assertion: "request-count-by-host:example.test<=2" },
  { kind: "assertObservation", assertion: "request-count-by-type:script=1" },
  { kind: "assertObservation", assertion: "no-page-errors" },
  { kind: "assertObservation", assertion: "no-console-errors" },
])
assert.equal(valid.valid, true)
assert.equal(valid.issues.length, 0)
assert.equal(validateBrowserInteractionScript([{ kind: "screenshot", fullPage: false }]).valid, true)
assert.deepEqual(validateBrowserInteractionScript([{ kind: "screenshot", fullPage: "yes" }]).issues.map((issue) => issue.message), ["screenshot step fullPage must be a boolean"])
assert.equal(browserStepRecord(0, { kind: "screenshot", fullPage: false }, "ok", "2026-01-01T00:00:00.000Z", Date.now(), "about:blank", {}).fullPage, false)

const invalid = validateBrowserInteractionScript([
  { kind: "assertObservation" },
  { kind: "assertObservation", assertion: "total-transfer-size<=100" },
])
assert.equal(invalid.valid, false)
assert.deepEqual(invalid.issues.map((issue) => issue.message), [
  "assertObservation step requires assertion",
  "assertObservation supports no-console-errors, no-page-errors, request-count-by-host:<host><op><number>, and request-count-by-type:<type><op><number>",
])

const network: BrowserProbeNetworkRecord[] = [
  { type: "response", url: "https://example.test/app.js", method: "GET", resourceType: "script", timestamp: "2026-06-29T00:00:00.000Z" },
  { type: "response", url: "https://example.test/style.css", method: "GET", resourceType: "stylesheet", timestamp: "2026-06-29T00:00:00.000Z" },
  { type: "response", url: "https://cdn.example.test/app.js", method: "GET", resourceType: "script", timestamp: "2026-06-29T00:00:00.000Z" },
]

assert.deepEqual(executeBrowserObservationAssertion({ kind: "assertObservation", assertion: "request-count-by-host:example.test=2" }, [], [], network), {
  kind: "probe",
  id: "request-count-by-host:example.test=2",
  assertion: "request-count-by-host:example.test=2",
  name: "example.test",
  state: "request-count-by-host",
  operator: "=",
  expected: 2,
  status: "pass",
  expectedBudget: 2,
  actual: 2,
  observed: 2,
  supportingArtifacts: ["files/browser/network.jsonl"],
  passed: true,
})

assert.equal(executeBrowserObservationAssertion({ kind: "assertObservation", assertion: "request-count-by-type:script<2" }, [], [], network).passed, false)
assert.equal(executeBrowserObservationAssertion({ kind: "assertObservation", assertion: "no-console-errors" }, [{ type: "log" }, { type: "error" }], [], network).passed, false)
assert.equal(executeBrowserObservationAssertion({ kind: "assertObservation", assertion: "no-page-errors" }, [], [{ type: "pageerror", name: "Error", message: "boom", timestamp: "2026-06-29T00:00:00.000Z" }], network).passed, false)

test("console assertions ignore only resource errors for requests aborted by preview policy", async () => {
  const events = new EventEmitter()
  const page = events as unknown as Page
  const consoleMessages: Record<string, unknown>[] = []
  const network: BrowserProbeNetworkRecord[] = []
  const { policyBlockedRequests } = createBrowserPreviewRouteTracker()
  const policyBlockedUrls = new Set<string>()
  attachBrowserCaptureListeners({ captureConsole: true, captureErrors: false, captureNetwork: true, consoleMessages, errors: [], network, page, policyBlockedRequests, policyBlockedUrls })

  const failure = "net::ERR_BLOCKED_BY_CLIENT.Inspector"
  const diagnostic = `Failed to load resource: ${failure}`
  const avatar = "https://secure.gravatar.com/avatar/test?s=24"
  const allowed = "https://site.example.test/missing.png"
  const request = (url: string) => ({ url: () => url, resourceType: () => "image", method: () => "GET", timing: () => ({}), failure: () => ({ errorText: failure }) })
  const emitConsole = (url: string, text: string, args: unknown[] = []) => events.emit("console", {
    args: () => args, type: () => "error", location: () => ({ url }), text: () => text,
  })
  const assertions = browserProbeAssertionsFromArgs(["assert=no-console-errors", "assert=no-errors"])
  const runAssertions = async () => [
    ...await executeBrowserProbeAssertions(page, assertions, consoleMessages, [], network, {}, policyBlockedUrls),
    executeBrowserObservationAssertion({ kind: "assertObservation", assertion: "no-console-errors" }, consoleMessages, [], network, policyBlockedUrls),
  ]
  const blockedRequest = request(avatar) as unknown as Parameters<typeof policyBlockedRequests.add>[0]
  policyBlockedRequests.add(blockedRequest)
  // Chrome can send the console diagnostic before the request failure.
  emitConsole(avatar, diagnostic)
  events.emit("requestfailed", blockedRequest)
  const evidence = { count: 1, urls: ["https://secure.gravatar.com/avatar/test?s=[redacted]"] }
  for (const result of await runAssertions()) {
    assert.equal(result.passed, true)
    assert.deepEqual(result.policyBlockedConsoleErrors, evidence)
  }
  assert.equal(consoleMessages.length, 1)

  for (const [url, text, args] of [
    [allowed, diagnostic, []],
    [allowed, "Failed to load resource: the server responded with a status of 404 (Not Found)", []],
    [avatar, diagnostic, [diagnostic]], // console.error() even with identical text and source URL
    [avatar.replace("s=24", "s=32"), diagnostic, []], // do not match on the redacted URL
  ] as const) {
    if (url === allowed && text === diagnostic) events.emit("requestfailed", request(url))
    emitConsole(url, text, [...args])
    for (const result of await runAssertions()) {
      assert.equal(result.passed, false)
      assert.deepEqual(result.policyBlockedConsoleErrors, evidence)
    }
    consoleMessages.pop()
  }
})
