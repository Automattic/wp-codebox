import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, test } from "node:test"
import { promisify } from "node:util"

import { runBrowserActionsCommand } from "../packages/runtime-playground/src/browser-actions-runner.js"
import { BrowserRequestRulesValidationError, decideBrowserRequest, parseBrowserRequestRules } from "../packages/runtime-playground/src/browser-request-rules.js"
import { type BrowserSession, openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"
import { wordpressRuntimeSpec } from "../scripts/test-kit.js"

const execFileAsync = promisify(execFile)
const cliEntry = join(resolve(import.meta.dirname, ".."), "packages/cli/dist/index.js")

const RULES = {
  schema: "wp-codebox/browser-request-rules/v1",
  applies_to: "non-safe",
  default: "block",
  method_override: { query_params: ["_method"], headers: ["x-http-method-override"] },
  rules: [
    { id: "deny.checkout", methods: ["POST", "PUT", "PATCH", "DELETE"], path: "^/checkout", decision: "block" },
    { id: "elsewhere.write", methods: ["POST"], host: "*.example.test", path: "^/", decision: "allow" },
    { id: "test-site.write", methods: ["POST"], host: "127.0.0.1", path: "^/wp/v2/sites/12345/", decision: "allow" },
  ],
}

// A local stub site: one page whose buttons send fetch requests. Nothing leaves loopback.
const PAGE = `<!doctype html><html><head><title>Rules stub</title></head><body>
<script>
async function send(id, method, path, headers) {
  const out = document.getElementById("out");
  try {
    const response = await fetch(path, { method, headers: headers || {}, body: method === "GET" ? undefined : "x=1" });
    out.insertAdjacentHTML("beforeend", "<p id='" + id + "'>" + id + ":" + response.status + "</p>");
  } catch (error) {
    out.insertAdjacentHTML("beforeend", "<p id='" + id + "'>" + id + ":blocked</p>");
  }
}
</script>
<button id="allowed" onclick="send('allowed', 'POST', '/wp/v2/sites/12345/posts')">allowed</button>
<button id="checkout" onclick="send('checkout', 'POST', '/checkout?cart=secret')">checkout</button>
<button id="other" onclick="send('other', 'POST', '/wp/v2/sites/999/posts')">other</button>
<button id="override-query" onclick="send('override-query', 'POST', '/wp/v2/sites/12345/posts/1?_method=DELETE')">override query</button>
<button id="override-header" onclick="send('override-header', 'POST', '/wp/v2/sites/12345/posts/1', { 'X-HTTP-Method-Override': 'DELETE' })">override header</button>
<button id="read" onclick="send('read', 'GET', '/wp/v2/sites/999/posts')">read</button>
<button id="flood" onclick="Promise.all(Array.from({ length: 60 }, (_, i) => fetch('/missing/' + i))).then(() => send('checkout', 'POST', '/checkout?cart=secret'))">flood</button>
<script>
async function show(id, url, body, init) {
  const out = document.getElementById("out");
  try {
    const response = await fetch(url, { method: "POST", body, ...(init || {}) });
    out.insertAdjacentHTML("beforeend", "<p id='" + id + "'>" + id + ":" + response.status + ":" + (await response.text()) + "</p>");
  } catch (error) {
    out.insertAdjacentHTML("beforeend", "<p id='" + id + "'>" + id + ":blocked</p>");
  }
}
</script>
<button id="launch" onclick="show('launch', '/sites/1/launch', 'x=1')">launch</button>
<button id="settings-public" onclick="show('settings-public', '/sites/1/settings', JSON.stringify({ blog_public: 1 }))">settings public</button>
<button id="settings-title" onclick="show('settings-title', '/sites/1/settings', JSON.stringify({ blogname: 'A title' }))">settings title</button>
<button id="cross-launch" onclick="show('cross-launch', 'http://localhost:' + location.port + '/sites/1/launch', 'x=1', { credentials: 'include' })">cross-origin launch</button>
<div id="out"></div>
</body></html>`

let root: string
let rulesFile: string
let server: Server
let siteUrl: string
const received: string[] = []
const opened: BrowserSession[] = []

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wp-codebox-request-rules-"))
  rulesFile = join(root, "rules.json")
  await writeFile(rulesFile, JSON.stringify(RULES))
  server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") received.push(`${req.method} ${req.url}`)
    req.resume()
    if (req.url === "/" || req.url?.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(PAGE)
      return
    }
    if (req.url?.startsWith("/missing/")) {
      res.writeHead(404)
      res.end()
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

function clickAndWait(id: string) {
  return [{ kind: "click" as const, selector: `#${id}` }, { kind: "waitFor" as const, selector: `#out #${id}` }]
}

test("request rules schema validation reports bad regexes and unknown fields", () => {
  assert.throws(() => parseBrowserRequestRules({ ...RULES, extra: true, rules: [{ id: "bad", path: "^/(unclosed", decision: "allow", method: "POST" }] }), (error: unknown) => {
    assert.ok(error instanceof BrowserRequestRulesValidationError)
    assert.equal(error.code, "invalid-browser-request-rules")
    assert.deepEqual(error.issues.map((issue) => issue.path).sort(), ["$.extra", "$.rules[0].method", "$.rules[0].path"])
    assert.match(error.message, /invalid regex/)
    return true
  })
  assert.throws(() => parseBrowserRequestRules({ schema: "wp-codebox/browser-request-rules/v2", default: "maybe", rules: [{ id: "a", decision: "allow" }, { id: "a", decision: "block" }] }), (error: unknown) => {
    assert.ok(error instanceof BrowserRequestRulesValidationError)
    assert.deepEqual(error.issues.map((issue) => issue.path), ["$.schema", "$.default", "$.rules[1].id"])
    return true
  })
  const rules = parseBrowserRequestRules(RULES)
  assert.equal(decideBrowserRequest(rules, { method: "GET", url: "https://a.example.test/checkout" }).evaluated, false)
  assert.equal(decideBrowserRequest(rules, { method: "POST", url: "https://a.example.test/checkout" }).rule, "deny.checkout", "first matching rule wins")
  assert.equal(decideBrowserRequest(rules, { method: "POST", url: "https://example.test/x" }).rule, "default", "a *. glob matches subdomains only")
  const smuggled = decideBrowserRequest(rules, { method: "GET", url: "https://a.example.test/x?_method=POST" })
  assert.equal(smuggled.effective_method, "POST")
  assert.equal(smuggled.rule, "elsewhere.write", "a safe wire method with a non-safe override is still decided")
})

test("a session applies allow, block, default, and method-override rules and records each decision", { timeout: 120_000 }, async () => {
  received.length = 0
  const artifacts = join(root, "session-rules")
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: artifacts, startUrl: "/", allowMutation: true, requestRules: rulesFile })
  opened.push(session)
  assert.equal(session.info().request_rules?.rules, 3)

  const steps = ["allowed", "checkout", "other", "override-query", "override-header", "read"].flatMap(clickAndWait)
  const first = await session.act(steps.slice(0, 6))
  assert.equal(first.ok, true, first.error)
  const second = await session.act(steps.slice(6))
  assert.equal(second.ok, true, second.error)
  assert.match(second.text, /allowed:200/)
  assert.match(second.text, /checkout:blocked/)
  assert.match(second.text, /other:blocked/)
  assert.match(second.text, /override-query:blocked/)
  assert.match(second.text, /override-header:blocked/)
  assert.match(second.text, /read:200/)
  assert.deepEqual(received, ["POST /wp/v2/sites/12345/posts"], "only the allowed write reaches the site")

  const closed = await session.close()
  assert.deepEqual(closed.request_rules, {
    "test-site.write": { allowed: 1, blocked: 0 },
    "deny.checkout": { allowed: 0, blocked: 1 },
    default: { allowed: 0, blocked: 3 },
  })
  const network = JSON.parse(await readFile(join(artifacts, closed.files.network_policy), "utf8"))
  assert.equal(network.read_only, false)
  const decisions = network.request_rules.decisions as Array<{ method: string; effective_method: string; url: string; rule: string; decision: string }>
  assert.deepEqual(decisions.map(({ rule, decision }) => `${rule}:${decision}`), ["test-site.write:allow", "deny.checkout:block", "default:block", "default:block", "default:block"])
  const checkout = decisions.find((decision) => decision.rule === "deny.checkout")
  assert.equal(checkout?.url, `${siteUrl}checkout?cart=[redacted]`, "query values are redacted")
  const overrides = decisions.filter((decision) => decision.method === "POST" && decision.effective_method === "DELETE")
  assert.equal(overrides.length, 2, "both method-override attempts are decided on the effective method")
  assert.ok(decisions.every((decision) => decision.method !== "GET"), "safe requests skip non-safe rules")
})

test("a request a rule blocks stays in failed_requests after ordinary failures fill the per-act limit", { timeout: 120_000 }, async () => {
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: join(root, "session-flood"), startUrl: "/", allowMutation: true, requestRules: rulesFile })
  opened.push(session)
  const observation = await session.act([{ kind: "click", selector: "#flood" }, { kind: "waitFor", selector: "#out #checkout" }])
  assert.equal(observation.ok, true, observation.error)
  assert.equal(observation.failed_requests.length, 50, "the per-act limit still holds")
  const blocked = observation.failed_requests.filter((entry) => entry.request_rule !== undefined)
  assert.deepEqual(blocked.map(({ method, url, request_rule }) => ({ method, url, request_rule })), [{ method: "POST", url: `${siteUrl}checkout?[redacted]`, request_rule: "deny.checkout" }])
  assert.equal(observation.failed_requests.at(-1)?.request_rule, "deny.checkout", "it replaces an ordinary entry, in arrival order")
})

const FULFILL_RULES = {
  schema: "wp-codebox/browser-request-rules/v1",
  default: "block",
  rules: [
    { id: "mock.launch", methods: ["POST"], path: "^/sites/[^/]+/launch$", decision: "fulfill", response: { json: { success: true } } },
    { id: "mock.public-settings", methods: ["POST"], path: "^/sites/[^/]+/settings$", body: "\"blog_public\"\\s*:\\s*1", decision: "fulfill", response: { status: 403, json: { code: "private" }, headers: { "X-Mocked": "1" } } },
    { id: "allow.settings", methods: ["POST"], path: "^/sites/[^/]+/settings$", decision: "allow" },
  ],
}

test("request rules validate fulfill responses and body patterns", () => {
  assert.throws(() => parseBrowserRequestRules({ ...FULFILL_RULES, default: "fulfill", rules: [
    { id: "no-response", decision: "fulfill" },
    { id: "stray-response", decision: "block", response: { json: {} } },
    { id: "bad-response", decision: "fulfill", response: { status: 99, json: {}, body: "x", headers: { "bad header": "x" }, extra: true } },
    { id: "bad-body", decision: "allow", body: "(" },
  ] }), (error: unknown) => {
    assert.ok(error instanceof BrowserRequestRulesValidationError)
    assert.deepEqual(error.issues.map((issue) => issue.path), [
      "$.default",
      "$.rules[0].response",
      "$.rules[1].response",
      "$.rules[2].response.extra",
      "$.rules[2].response.status",
      "$.rules[2].response.headers.bad header",
      "$.rules[2].response",
      "$.rules[3].body",
    ])
    return true
  })
  const rules = parseBrowserRequestRules(FULFILL_RULES)
  assert.deepEqual(rules.rules[1].response, { status: 403, headers: { "x-mocked": "1" }, body: "{\"code\":\"private\"}", content_type: "application/json; charset=utf-8" })
  const settings = (body: string | null) => decideBrowserRequest(rules, { method: "POST", url: "https://example.test/sites/1/settings", body }).rule
  assert.equal(settings(JSON.stringify({ blog_public: 1 })), "mock.public-settings")
  assert.equal(settings(JSON.stringify({ blogname: "x" })), "allow.settings")
  assert.equal(settings(null), "allow.settings", "a rule with a body pattern never matches a request without a body")
})

test("a fulfill rule answers the page with its response, keeps the request off the server, and reports it", { timeout: 120_000 }, async () => {
  received.length = 0
  const artifacts = join(root, "session-fulfill")
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: artifacts, startUrl: "/", allowMutation: true, requestRules: FULFILL_RULES as Parameters<typeof openBrowserSession>[0]["requestRules"], args: ["allow-host=localhost"] })
  opened.push(session)
  const observation = await session.act(["launch", "settings-public", "settings-title", "cross-launch"].flatMap(clickAndWait))
  assert.equal(observation.ok, true, observation.error)
  assert.match(observation.text, /launch:200:\{"success":true\}/)
  assert.match(observation.text, /settings-public:403:\{"code":"private"\}/)
  assert.match(observation.text, /settings-title:200:\{\}/)
  assert.match(observation.text, /cross-launch:200:\{"success":true\}/, "a cross-origin request with credentials gets CORS headers")
  assert.deepEqual(received, ["POST /sites/1/settings"], "only the allowed write reaches the site")
  assert.deepEqual(observation.fulfilled_requests.map(({ method, url, status, request_rule }) => ({ method, url, status, request_rule })), [
    { method: "POST", url: `${siteUrl}sites/1/launch`, status: 200, request_rule: "mock.launch" },
    { method: "POST", url: `${siteUrl}sites/1/settings`, status: 403, request_rule: "mock.public-settings" },
    { method: "POST", url: `${siteUrl.replace("127.0.0.1", "localhost")}sites/1/launch`, status: 200, request_rule: "mock.launch" },
  ])
  assert.deepEqual(observation.failed_requests.filter((entry) => entry.url.includes("/sites/1/")), [], "a fulfilled request is not a failure, even with an error status")
  const closed = await session.close()
  assert.deepEqual(closed.request_rules, {
    "mock.launch": { allowed: 0, blocked: 0, fulfilled: 2 },
    "mock.public-settings": { allowed: 0, blocked: 0, fulfilled: 1 },
    "allow.settings": { allowed: 1, blocked: 0 },
  })
})

test("without allow-mutation request rules cannot allow a write", { timeout: 120_000 }, async () => {
  received.length = 0
  const artifacts = join(root, "session-read-only")
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: artifacts, startUrl: "/", requestRules: RULES as Parameters<typeof openBrowserSession>[0]["requestRules"] })
  opened.push(session)
  assert.equal(session.grants.mutation, false)
  const observation = await session.act([...clickAndWait("allowed"), ...clickAndWait("read")])
  assert.equal(observation.ok, true, observation.error)
  assert.match(observation.text, /allowed:blocked/)
  assert.match(observation.text, /read:200/)
  assert.deepEqual(received, [])
  const closed = await session.close()
  const network = JSON.parse(await readFile(join(artifacts, closed.files.network_policy), "utf8"))
  assert.equal(network.read_only, true)
  assert.ok(network.blocked_methods >= 1)
})

test("site-url wordpress.browser-actions runs accept request-rules and write decision evidence", { timeout: 120_000 }, async () => {
  received.length = 0
  const artifactRoot = join(root, "actions")
  const result = await runBrowserActionsCommand({
    artifactRoot,
    runtimeSpec: wordpressRuntimeSpec({ commands: ["wordpress.browser-actions"] }),
    target: existingSiteBrowserTarget(siteUrl),
    spec: {
      command: "wordpress.browser-actions",
      args: ["url=/", "allow-mutation=true", `request-rules=@${rulesFile}`, `steps-json=${JSON.stringify([...clickAndWait("allowed"), ...clickAndWait("checkout")])}`, "capture=steps"],
    },
  })
  assert.deepEqual(received, ["POST /wp/v2/sites/12345/posts"])
  assert.equal(result.artifact.files.requestRules, "files/browser/request-rules.json")
  assert.equal(result.artifact.summary.requestRules?.allowed, 1)
  assert.equal(result.artifact.summary.requestRules?.blocked, 1)
  const evidence = JSON.parse(await readFile(join(artifactRoot, "files/browser/request-rules.json"), "utf8"))
  assert.deepEqual(evidence.counts, { "test-site.write": { allowed: 1, blocked: 0 }, "deny.checkout": { allowed: 0, blocked: 1 } })
})

test("browser-session open rejects invalid request rules before starting a session", { timeout: 60_000, skip: existsSync(cliEntry) ? false : "packages/cli is not built" }, async () => {
  const bad = join(root, "bad-rules.json")
  await writeFile(bad, JSON.stringify({ ...RULES, rules: [{ id: "x", path: "(", decision: "allow" }] }))
  const failure = await execFileAsync(process.execPath, [cliEntry, "browser-session", "open", "--site-url", siteUrl, "--registry", join(root, "cli-registry"), "--session-id", "bad_rules", "--request-rules", bad, "--json"], { cwd: root }).then(() => undefined, (error: unknown) => error as { code?: number; stdout?: string; stderr?: string })
  assert.ok(failure, "open must fail")
  assert.notEqual(failure.code, 0)
  assert.match(`${failure.stdout ?? ""}${failure.stderr ?? ""}`, /rules\[0\]\.path: invalid regex/)
})
