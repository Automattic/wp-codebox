import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const exec = promisify(execFile)
const cli = fileURLToPath(new URL("../packages/cli/dist/index.js", import.meta.url))

test("CLI acts add exact hosts to a live block-mode browser session", { timeout: 90_000 }, async (t) => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    const request = `${req.method} ${req.headers.host}${req.url}`
    requests.push(request)
    if (req.url === "/pixel.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" })
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')
      return
    }
    res.writeHead(200, { "content-type": "text/html" })
    res.end(req.url === "/wp-admin/" ? '<title>New site</title><img src="/pixel.svg"><img src="/rule-blocked.svg"><form action="/write" method="post"><button>Save</button></form>' : "<title>Signup</title>")
  })
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const first = `http://127.0.0.1:${address.port}`
  const second = `http://localhost:${address.port}/wp-admin/`
  const third = `http://other.localhost:${address.port}/`
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-scope-extension-"))
  const lookup = ["--registry", join(root, "registry"), "--session-id", "extension"]
  async function run(command: string, ...args: string[]) {
    try {
      const { stdout } = await exec(process.execPath, [cli, "browser-session", command, ...lookup, ...args, "--json"], { timeout: 30_000 })
      return { code: 0, body: JSON.parse(stdout) }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return { code: failure.code ?? 1, body: failure.stdout ? JSON.parse(failure.stdout) : { stderr: failure.stderr } }
    }
  }
  t.after(async () => {
    try {
      await run("close")
    } finally {
      await new Promise<void>((closed) => server.close(() => closed()))
      await rm(root, { recursive: true, force: true })
    }
  })

  const rules = { schema: "wp-codebox/browser-request-rules/v1", applies_to: "all", default: "allow", rules: [
    { id: "block-fixture", host: "localhost", path: "^/rule-blocked\\.svg$", decision: "block" },
  ] }
  const opened = await run("open", "--site-url", first, "--artifacts", root, "--arg", "network-policy=block", "--request-rules", JSON.stringify(rules))
  assert.equal(opened.code, 0, JSON.stringify(opened.body))
  const navigate = (url: string, ...flags: string[]) => run("act", "--steps-json", JSON.stringify([{ kind: "navigate", url }]), ...flags)
  const before = await navigate(second)
  assert.equal(before.code, 1)
  assert.equal(before.body.diagnostics[0].details.requires, "navigation-scope")

  const invalid = await navigate(second, "--navigate-host", "localhost", "--allow-host", `localhost:${address.port}`)
  assert.equal(invalid.code, 1)
  assert.equal(invalid.body.diagnostics[0].code, "browser-session-step-refused")
  assert.equal(invalid.body.diagnostics[0].details.requires, "scope-extension")
  assert.ok(!requests.some((request) => request.endsWith("/wp-admin/")))

  const added = [
    { host: "localhost", kind: "navigate", act_index: 3 },
    { host: "localhost", kind: "allow", act_index: 3 },
  ]
  const grant = await navigate(second, "--navigate-host", "localhost", "--navigate-host=LOCALHOST", "--allow-host", "localhost")
  assert.equal(grant.code, 0, JSON.stringify(grant.body))
  assert.equal(grant.body.title, "New site")
  assert.deepEqual(grant.body.network_policy.added, added)
  assert.ok(requests.includes(`GET localhost:${address.port}/pixel.svg`))
  assert.ok(grant.body.failed_requests.some((request: { request_rule?: string }) => request.request_rule === "block-fixture"))
  assert.ok(!requests.some((request) => request.endsWith("/rule-blocked.svg")))

  const save = await run("act", "--steps-json", JSON.stringify([{ kind: "click", text: "Save" }]))
  assert.equal(save.code, 0, JSON.stringify(save.body))
  assert.ok(!requests.some((request) => request.startsWith("POST ")))
  const stillAllowed = await navigate(second)
  assert.equal(stillAllowed.code, 0, JSON.stringify(stillAllowed.body))
  const refused = await navigate(third, "--allow-host", "unused.test")
  assert.equal(refused.code, 1)
  assert.equal(refused.body.diagnostics[0].details.requires, "navigation-scope")
  const observed = await run("observe", "--allow-host", "localhost", "--allow-host", "other.localhost")
  assert.equal(observed.code, 0, JSON.stringify(observed.body))
  const observedAddition = { host: "other.localhost", kind: "allow", act_index: observed.body.sequence }
  assert.deepEqual(observed.body.network_policy.added, [observedAddition])
  const allowOnly = await navigate(third)
  assert.equal(allowOnly.code, 1)
  assert.equal(allowOnly.body.diagnostics[0].details.requires, "navigation-scope")

  const closed = await run("close")
  assert.equal(closed.code, 0, JSON.stringify(closed.body))
  const policy = JSON.parse(await readFile(join(root, closed.body.files.network_policy), "utf8"))
  const summary = JSON.parse(await readFile(join(root, closed.body.files.summary), "utf8"))
  assert.deepEqual(policy.added, [...added, observedAddition])
  assert.ok(policy.blocked_methods > 0)
  assert.deepEqual(policy.navigate_hosts, ["localhost"])
  assert.deepEqual(policy.allow_hosts, ["localhost", "other.localhost"])
  assert.deepEqual(summary.navigate_hosts, policy.navigate_hosts)
  assert.deepEqual(summary.allow_hosts, policy.allow_hosts)
})
