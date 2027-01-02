import assert from "node:assert/strict"
import { test } from "node:test"

import { compileBrowserRequestBlockPattern, validateBrowserInteractionScript } from "../packages/runtime-core/src/browser-interaction.js"
import { BrowserRequestBlocker } from "../packages/runtime-playground/src/browser-request-blocks.js"
import { browserSessionStepClass } from "../packages/runtime-playground/src/browser-session-contract.js"

test("block patterns: globs match across slashes, /regex/ is a regex, everything else is literal", () => {
  const glob = compileBrowserRequestBlockPattern("*domains/suggestions*")
  assert.equal(glob.test("https://public-api.wordpress.com/rest/v1.1/domains/suggestions?query=a"), true)
  assert.equal(glob.test("https://public-api.wordpress.com/rest/v1.1/domains/other"), false)

  const literal = compileBrowserRequestBlockPattern("https://example.test/a.b?x=1")
  assert.equal(literal.test("https://example.test/a.b?x=1"), true, "? and . are literal")
  assert.equal(literal.test("https://example.test/aXb?x=1"), false)
  assert.equal(literal.test("https://example.test/a.b?x=12"), false, "a glob without * matches the whole URL")

  const regex = compileBrowserRequestBlockPattern("/\\/sites\\/[^/]+\\/launch$/i")
  assert.equal(regex.test("https://example.test/SITES/1/launch"), true)
  assert.equal(regex.flags, "i")

  assert.throws(() => compileBrowserRequestBlockPattern("/(unclosed/"), /invalid regex/)
  assert.throws(() => compileBrowserRequestBlockPattern("/a/g"), /flags/)
  assert.throws(() => compileBrowserRequestBlockPattern(""), /non-empty/)
  assert.throws(() => compileBrowserRequestBlockPattern(`*${"a".repeat(600)}`), /at most/)
})

test("blockRequests, unblockRequests, and navigate.block validate their fields", () => {
  const valid = validateBrowserInteractionScript([
    { kind: "blockRequests", patterns: ["*domains/suggestions*", "/launch$/"], resourceTypes: ["xhr", "fetch"], scope: "session" },
    { kind: "blockRequests", patterns: ["*.png"] },
    { kind: "navigate", url: "/", block: ["*domains/suggestions*"] },
    { kind: "unblockRequests", patterns: ["*.png"] },
    { kind: "unblockRequests" },
    { kind: "scroll", selector: "main", block: "center" },
  ])
  assert.deepEqual(valid.issues, [])

  const invalid = validateBrowserInteractionScript([
    { kind: "blockRequests" },
    { kind: "blockRequests", patterns: [] },
    { kind: "blockRequests", patterns: ["/(bad/"] },
    { kind: "blockRequests", patterns: ["*x*"], resourceTypes: ["xhr", "bogus"] },
    { kind: "blockRequests", patterns: ["*x*"], scope: "act" },
    { kind: "blockRequests", patterns: Array.from({ length: 51 }, (_, index) => `*${index}*`) },
    { kind: "unblockRequests", patterns: [] },
    { kind: "navigate", url: "/", block: "*x*" },
    { kind: "navigate", url: "/", block: [] },
    { kind: "scroll", selector: "main", block: ["center"] },
  ])
  assert.deepEqual(invalid.issues.map((issue) => issue.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.match(invalid.issues[2].message, /invalid regex/)
  assert.match(invalid.issues[3].message, /resourceTypes/)
  assert.match(invalid.issues[4].message, /scope must be step or session/)
  assert.match(invalid.issues[5].message, /at most 50/)
})

test("block steps need no session grant: they only abort requests", () => {
  assert.equal(browserSessionStepClass("blockRequests"), "observe")
  assert.equal(browserSessionStepClass("unblockRequests"), "observe")
})

/** A page stub that records route installs and lets a test push a request through the installed handler. */
function fakePage() {
  const log: string[] = []
  let handler: ((route: unknown) => Promise<void>) | undefined
  const page = {
    isClosed: () => false,
    route: async (_url: string, next: (route: unknown) => Promise<void>) => { handler = next; log.push("route") },
    unroute: async () => { handler = undefined; log.push("unroute") },
  }
  const send = async (url: string, resourceType = "fetch") => {
    if (!handler) return "continued"
    let outcome = ""
    const request = { url: () => url, resourceType: () => resourceType }
    await handler({ request: () => request, abort: async (code: string) => { outcome = `aborted:${code}` }, fallback: async () => { outcome = "continued" } })
    return outcome
  }
  return { page, log, send }
}

test("the blocker scopes patterns by step, navigation, and session, and removes its route when idle", async () => {
  const { page, log, send } = fakePage()
  const blocker = new BrowserRequestBlocker(page as never)
  const url = "https://example.test/rest/domains/suggestions"

  await blocker.beginStep("blockRequests")
  await blocker.block(["*suggestions*"])
  await blocker.beginStep("click")
  assert.equal(await send(url), "aborted:blockedbyclient")
  assert.equal(await send("https://example.test/other"), "continued", "unmatched requests fall back to other routes")
  await blocker.beginStep("waitFor")
  assert.equal(await send(url), "aborted:blockedbyclient", "waits right after the covered step stay covered")
  await blocker.beginStep("click")
  assert.equal(await send(url), "continued", "the next active step ends a step-scoped block")
  assert.deepEqual(log, ["route", "unroute"])

  await blocker.beginStep("navigate")
  await blocker.blockForNavigation(["*suggestions*"])
  await blocker.beginStep("click")
  assert.equal(await send(url), "aborted:blockedbyclient", "a navigation block covers the loaded document")
  await blocker.beginStep("reload")
  assert.equal(await send(url), "continued", "the next navigation ends it")

  await blocker.block(["*suggestions*"], { scope: "session", resourceTypes: ["xhr"] })
  await blocker.beginStep("click")
  await blocker.endAct()
  assert.equal(await send(url, "fetch"), "continued", "resourceTypes narrows the match")
  assert.equal(await send(url, "xhr"), "aborted:blockedbyclient", "session blocks outlive the act")
  assert.deepEqual(blocker.active(), [{ pattern: "*suggestions*", scope: "session", resourceTypes: ["xhr"] }])
  assert.equal(await blocker.unblock(["*nothing*"]), 0)
  assert.equal(await blocker.unblock(), 1)
  assert.equal(await send(url, "xhr"), "continued")
  assert.deepEqual(blocker.countSummary(), [{ pattern: "*suggestions*", blocked: 4 }])

  await blocker.block(["*a*"], { scope: "session" })
  await blocker.dispose()
  assert.equal(log.at(-1), "unroute", "close removes the route")
  await assert.rejects(blocker.block(["*a*"]), /no longer available/)
})
