import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"

import { runBrowserActionsCommand } from "../packages/runtime-playground/src/browser-actions-runner.js"
import { type BrowserSession, openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"
import { wordpressRuntimeSpec } from "../scripts/test-kit.js"

// A local stub site: its page fetches two endpoints on load and on demand. Nothing leaves loopback.
const PAGE = `<!doctype html><html><head><title>Blocks stub</title></head><body>
<script>
async function load(id, path, init) {
  const out = document.getElementById("out");
  try {
    const response = await fetch(path, init);
    out.insertAdjacentHTML("beforeend", "<p id='" + id + "'>" + id + ":" + response.status + "</p>");
  } catch (error) {
    out.insertAdjacentHTML("beforeend", "<p id='" + id + "'>" + id + ":blocked</p>");
  }
}
addEventListener("DOMContentLoaded", () => { load("suggest", "/rest/v1.1/domains/suggestions?query=secret"); load("site", "/rest/v1.1/sites/example"); });
</script>
<button id="again" onclick="document.getElementById('out').innerHTML = ''; load('suggest', '/rest/v1.1/domains/suggestions?query=secret'); load('site', '/rest/v1.1/sites/example')">again</button>
<button id="write" onclick="load('write', '/rest/v1.1/sites/example/launch', { method: 'POST', body: 'x=1' })">write</button>
<div id="out"></div>
</body></html>`

let root: string
let server: Server
let siteUrl: string
const received: string[] = []
const opened: BrowserSession[] = []

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wp-codebox-request-blocks-"))
  server = createServer((req, res) => {
    received.push(`${req.method} ${req.url?.split("?")[0]}`)
    req.resume()
    if (req.url === "/" || req.url?.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(PAGE)
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end("{}")
  })
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()))
  const address = server.address()
  siteUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/`
})

after(async () => {
  await Promise.all(opened.map(async (session) => await session.close().catch(() => undefined)))
  await new Promise<void>((resolveClose) => server?.close(() => resolveClose()))
  server?.closeAllConnections?.()
  await rm(root, { recursive: true, force: true })
})

const settled = [{ kind: "waitFor" as const, selector: "#out #suggest" }, { kind: "waitFor" as const, selector: "#out #site" }]
const suggestions = "/rest/v1.1/domains/suggestions"

async function networkLog(artifacts: string, file: string | undefined): Promise<Array<Record<string, unknown>>> {
  assert.ok(file, "network capture is written")
  return (await readFile(join(artifacts, file), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

test("navigate.block aborts matched requests for that navigation only and logs them as blocked", { timeout: 120_000 }, async () => {
  received.length = 0
  const artifacts = join(root, "session-navigate")
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: artifacts, startUrl: false, capture: ["network"] })
  opened.push(session)

  const first = await session.act([{ kind: "navigate", url: "/", block: ["*domains/suggestions*"] }, ...settled])
  assert.equal(first.ok, true, first.error)
  assert.match(first.text, /suggest:blocked/)
  assert.match(first.text, /site:200/)
  assert.ok(!received.includes(`GET ${suggestions}`), "the blocked request never reached the server")
  const failed = first.failed_requests.find((entry) => entry.blocked_pattern !== undefined)
  assert.deepEqual(failed && { url: failed.url, failure: failed.failure, blocked_pattern: failed.blocked_pattern }, { url: `${siteUrl}rest/v1.1/domains/suggestions?[redacted]`, failure: "net::ERR_BLOCKED_BY_CLIENT.Inspector", blocked_pattern: "*domains/suggestions*" })

  // The navigation's block ended with the act: the same request now goes through.
  const second = await session.act([{ kind: "click", selector: "#again" }, ...settled])
  assert.equal(second.ok, true, second.error)
  assert.match(second.text, /suggest:200/)
  assert.ok(received.includes(`GET ${suggestions}`))

  const closed = await session.close()
  const network = await networkLog(artifacts, closed.files.network)
  const blocked = network.filter((record) => record.blocked === true)
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].type, "requestfailed")
  assert.equal(blocked[0].blockedPattern, "*domains/suggestions*")
  assert.match(String(blocked[0].url), /domains\/suggestions/)
  assert.doesNotMatch(String(blocked[0].url), /secret/, "query values stay redacted")
  assert.ok(network.filter((record) => record.blocked === undefined).length > 0, "other requests carry no blocked field")
  const policy = JSON.parse(await readFile(join(artifacts, closed.files.network_policy), "utf8"))
  assert.deepEqual(policy.blocked_patterns, [{ pattern: "*domains/suggestions*", blocked: 1 }])
})

test("blockRequests scopes: step covers the next step, session lasts until unblockRequests", { timeout: 120_000 }, async () => {
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: join(root, "session-scopes"), startUrl: "/" })
  opened.push(session)
  await session.act(settled)

  const stepScoped = await session.act([{ kind: "blockRequests", patterns: ["/\\/sites\\/example$/"], resourceTypes: ["fetch"] }, { kind: "click", selector: "#again" }, ...settled])
  assert.equal(stepScoped.ok, true, stepScoped.error)
  assert.match(stepScoped.text, /site:blocked/)
  assert.match(stepScoped.text, /suggest:200/)
  const afterStep = await session.act([{ kind: "click", selector: "#again" }, ...settled])
  assert.match(afterStep.text, /site:200/, "a step-scoped block does not outlive its act")
  const nextStep = await session.act([{ kind: "blockRequests", patterns: ["*sites/example"] }, { kind: "click", selector: "#again" }, ...settled, { kind: "click", selector: "#again" }, ...settled])
  assert.equal(nextStep.ok, true, nextStep.error)
  assert.match(nextStep.text, /site:200/, "a step-scoped block ends when the step after its waits starts")
  assert.equal(nextStep.failed_requests.filter((entry) => entry.blocked_pattern === "*sites/example").length, 1, "it blocked during the covered step")

  const wrongType = await session.act([{ kind: "blockRequests", patterns: ["*sites/example"], resourceTypes: ["image"] }, { kind: "click", selector: "#again" }, ...settled])
  assert.match(wrongType.text, /site:200/, "resourceTypes narrows what a pattern blocks")

  await session.act([{ kind: "blockRequests", patterns: ["*sites/example", "*suggestions*"], scope: "session" }])
  const blockedAcrossActs = await session.act([{ kind: "click", selector: "#again" }, ...settled])
  assert.match(blockedAcrossActs.text, /site:blocked/)
  assert.match(blockedAcrossActs.text, /suggest:blocked/)

  const partly = await session.act([{ kind: "unblockRequests", patterns: ["*sites/example"] }, { kind: "click", selector: "#again" }, ...settled])
  assert.match(partly.text, /site:200/)
  assert.match(partly.text, /suggest:blocked/)

  const all = await session.act([{ kind: "unblockRequests" }, { kind: "click", selector: "#again" }, ...settled])
  assert.match(all.text, /site:200/)
  assert.match(all.text, /suggest:200/)
})

test("block patterns compose with the read-only guard and request rules", { timeout: 120_000 }, async () => {
  received.length = 0
  const rules = join(root, "rules.json")
  await writeFile(rules, JSON.stringify({ schema: "wp-codebox/browser-request-rules/v1", default: "allow", rules: [{ id: "mock.site", methods: ["GET"], path: "^/rest/v1.1/sites/example$", decision: "fulfill", response: { status: 202, json: {} } }], applies_to: "all" }))
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: join(root, "session-compose"), startUrl: false, requestRules: rules })
  opened.push(session)
  const observation = await session.act([{ kind: "navigate", url: "/", block: ["*suggestions*"] }, ...settled, { kind: "click", selector: "#write" }, { kind: "waitFor", selector: "#out #write" }])
  assert.equal(observation.ok, true, observation.error)
  assert.match(observation.text, /suggest:blocked/, "the block pattern aborts first")
  assert.match(observation.text, /site:202/, "unmatched requests fall back to the request rules")
  assert.match(observation.text, /write:blocked/, "the read-only guard still aborts writes")
  assert.deepEqual(observation.fulfilled_requests.map((entry) => entry.request_rule), ["mock.site"])
  assert.ok(!received.some((entry) => entry.startsWith("POST ")), "no write reached the server")
})

test("a session refuses an invalid block step before running any step", { timeout: 120_000 }, async () => {
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: join(root, "session-refuse"), startUrl: "/" })
  opened.push(session)
  await assert.rejects(session.act([{ kind: "blockRequests", patterns: ["/(bad/"] }]), (error: unknown) => {
    const diagnostic = (error as { diagnostic?: { code: string; requires: string; message: string } }).diagnostic
    assert.equal(diagnostic?.code, "browser-session-step-refused")
    assert.equal(diagnostic?.requires, "valid-step")
    assert.match(diagnostic?.message ?? "", /invalid regex/)
    return true
  })
})

test("wordpress.browser-actions runs block steps and marks blocked network records", { timeout: 120_000 }, async () => {
  const artifacts = join(root, "actions")
  const steps = [{ kind: "blockRequests", patterns: ["*suggestions*"], scope: "session" }, { kind: "navigate", url: "/" }, ...settled]
  const result = await runBrowserActionsCommand({
    artifactRoot: artifacts,
    runtimeSpec: wordpressRuntimeSpec({ commands: ["wordpress.browser-actions"] }),
    target: existingSiteBrowserTarget(siteUrl),
    spec: { command: "wordpress.browser-actions", args: ["url=/", "allow-mutation=true", `steps-json=${JSON.stringify(steps)}`, "capture=steps,network"] },
  })
  assert.equal(result.artifact.summary.status ?? "passed", "passed", JSON.stringify(result.artifact.summary))
  const network = await networkLog(artifacts, "files/browser/network.jsonl")
  const blocked = network.filter((record) => record.blocked === true)
  assert.deepEqual(blocked.map((record) => record.blockedPattern), ["*suggestions*"])
})
