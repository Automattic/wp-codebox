import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { promisify } from "node:util"

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, "../packages/cli/dist/index.js")

const fixturePage = `<title>Network fixture</title><script>
  Promise.all([
    fetch('/rest/v1.1/sites/example.test?http_envelope=1').then((r) => r.text()),
    fetch('/api/fail?_wpnonce=private-query-nonce').then((r) => r.text()),
    fetch('/api/watched').then((r) => r.text()),
    fetch('/api/ok').then((r) => r.text()),
  ]).then(() => { document.title = 'Network fixture ready'; document.body.innerHTML = '<p id="ready">Ready</p>'; });
</script>`

async function open(t: TestContext, flags: string[], id: string) {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-session-network-"))
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.test").pathname
    res.setHeader("x-request-id", `req-${path}`)
    res.setHeader("x-ac", "3.dca _dca MISS")
    res.setHeader("set-cookie", "fixture=private-cookie-value")
    if (path === "/rest/v1.1/sites/example.test") {
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ code: 404, headers: [{ name: "Content-Type", value: "application/json" }], body: { error: "unknown_blog", message: "Unknown blog", token: "private-token-value" } }))
    } else if (path === "/api/fail") {
      res.statusCode = 500
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ code: "internal_error", message: "Database went away", nonce: "private-nonce-value" }))
    } else if (path === "/api/unread") {
      res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" })
      res.end(JSON.stringify({ code: "rest_post_invalid_id", message: "No such template" }))
    } else if (path === "/api/long") {
      res.statusCode = 500
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ message: "Too long", trace: "x".repeat(900_000) }))
    } else if (path === "/api/watched") {
      res.setHeader("content-type", "text/plain")
      res.end("watched body")
    } else if (path === "/api/ok") {
      res.setHeader("content-type", "application/json")
      res.end("{\"ok\":true}")
    } else {
      res.setHeader("content-type", "text/html")
      res.end(path === "/fixture" ? fixturePage : "<title>Home</title>")
    }
  })
  const lookup = ["--registry", root, "--session-id", id]
  let closed = false
  const run = async (command: string, ...args: string[]) => {
    try {
      const { stdout } = await exec(process.execPath, [cli, "browser-session", command, ...args, "--json"], { maxBuffer: 16 * 1024 * 1024 })
      return JSON.parse(stdout)
    } catch (error) {
      const stdout = (error as { stdout?: string }).stdout
      if (stdout) return JSON.parse(stdout)
      throw error
    }
  }
  t.after(async () => {
    if (!closed) await run("close", ...lookup).catch(() => undefined)
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const opened = await run("open", ...lookup, "--site-url", `http://127.0.0.1:${address.port}`, "--artifacts", root, ...flags)
  assert.equal(opened.status, "open", JSON.stringify(opened))
  return {
    root,
    opened,
    act: (...steps: object[]) => run("act", ...lookup, "--steps-json", JSON.stringify(steps)),
    network: (...args: string[]) => run("network", ...lookup, ...args),
    close: async () => {
      try {
        return await run("close", ...lookup)
      } finally {
        closed = true
      }
    },
  }
}

test("reads failed bodies, envelope failures, and identifying headers live and after close", { timeout: 90_000 }, async (t) => {
  const session = await open(t, ["--capture", "network", "--capture-failed-bodies", "--capture-body-url", "*/api/watched"], "network-test")
  assert.ok(session.opened.networkCommand.includes("network"))
  const start = await session.network()
  assert.equal(start.schema, "wp-codebox/browser-session-network/v1")
  assert.equal(start.status, "open")
  assert.ok(start.records.length >= 1, "the open navigation is already recorded")
  const cursor = start.next_seq

  const act = await session.act({ kind: "navigate", url: "/fixture" }, { kind: "waitFor", selector: "#ready", timeoutMs: 10_000 })
  assert.equal(act.title, "Network fixture ready")

  const failed = await session.network("--since", String(cursor), "--failed-only")
  assert.equal(failed.since, cursor)
  const paths = failed.records.map((record: { url: string }) => new URL(record.url).pathname)
  assert.deepEqual(paths.sort(), ["/api/fail", "/rest/v1.1/sites/example.test"])
  const envelope = failed.records.find((record: { url: string }) => record.url.includes("/sites/"))
  assert.equal(envelope.status, 200)
  assert.equal(envelope.envelopeStatus, 404)
  assert.match(envelope.responseTextPreview, /unknown_blog/)
  const fail = failed.records.find((record: { url: string }) => record.url.includes("/api/fail"))
  assert.equal(fail.status, 500)
  assert.match(fail.responseTextPreview, /Database went away/)
  assert.equal(fail.responseHeaders["x-request-id"], "req-/api/fail")
  assert.equal(fail.responseHeaders["x-ac"], "3.dca _dca MISS")
  assert.equal(fail.responseHeaders["set-cookie"], undefined)
  for (const record of failed.records) assert.ok(record.seq > cursor)

  const watched = await session.network("--since", String(cursor), "--url-contains", "/api/")
  const byPath = Object.fromEntries(watched.records.map((record: { url: string }) => [new URL(record.url).pathname, record]))
  assert.equal(byPath["/api/watched"].responseTextPreview, "watched body", "URL patterns capture successful responses")
  assert.equal(byPath["/api/ok"].responseTextPreview, undefined, "successful unmatched responses keep no body")
  assert.ok(byPath["/api/ok"].responseHeaders["x-request-id"])

  const caughtUp = await session.network("--since", String(watched.latest_seq))
  assert.deepEqual(caughtUp.records, [])

  const result = await session.close()
  assert.equal(result.errors, undefined, JSON.stringify(result.errors))
  const raw = await readFile(join(session.root, result.files.network), "utf8")
  assert.doesNotMatch(raw, /private-token-value|private-nonce-value|private-cookie-value|private-query-nonce/)
  const network = raw.trim().split("\n").map((line) => JSON.parse(line))
  const seqs = network.map((record: { seq: number }) => record.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
  assert.ok(network.some((record: { envelopeStatus?: number }) => record.envelopeStatus === 404))

  const afterClose = await session.network("--failed-only")
  assert.equal(afterClose.status, "closed")
  assert.deepEqual(afterClose.records.map((record: { seq: number }) => record.seq).sort(), [...failed.records.map((record: { seq: number }) => record.seq)].sort())
})

test("logs a failed response the page never reads, and one with a long unbroken text", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "network", "--capture-failed-bodies", "--allow-evaluate"], "network-unread")
  const act = await session.act({ kind: "evaluate", expression: "Promise.all(['/api/unread', '/api/long'].map((url) => fetch(url))).then((responses) => { window.responses = responses })" })
  assert.equal(act.ok, true, JSON.stringify(act.error))
  const { records } = await session.network("--failed-only")
  const previews = Object.fromEntries(records.map((record: { url: string; responseTextPreview?: string }) => [new URL(record.url).pathname, record.responseTextPreview]))
  assert.match(previews["/api/unread"], /No such template/)
  assert.match(previews["/api/long"], /Too long/)

  const read = await session.act({ kind: "evaluate", expression: "responses[0].json().then(({ message }) => message)" })
  assert.equal(read.steps[0].output.result, "No such template", "the page can still read it")
  assert.equal((await session.network("--failed-only")).records.length, 2, "and it is logged once")
})

test("reports what fails between two calls with the next one, and only once", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--allow-evaluate"], "network-between")
  const failLater = (count: number) => session.act({ kind: "evaluate", expression: `void setTimeout(() => { for (let i = 0; i < ${count}; i++) fetch('/api/fail') }, 500)` })
  const settle = () => new Promise((done) => setTimeout(done, 2_500))
  await failLater(1)
  await settle()
  const failed = async () => (await session.act({ kind: "evaluate", expression: "fetch('/api/unread').then(() => 0)" })).failed_requests.map(({ url }: { url: string }) => new URL(url).pathname)
  assert.deepEqual(await failed(), ["/api/fail", "/api/unread"])
  assert.deepEqual(await failed(), ["/api/unread"])

  await failLater(60)
  await settle()
  assert.deepEqual(await failed(), [...Array(10).fill("/api/fail"), "/api/unread"], "a noisy page leaves room for the act's own")
})

test("network requires the network capture", { timeout: 60_000 }, async (t) => {
  const session = await open(t, [], "network-off")
  const refused = await session.network()
  assert.equal(refused.success, false)
  assert.equal(refused.diagnostics[0].code, "browser-session-network-not-captured")
})

test("body capture flags require --capture network", async () => {
  await assert.rejects(exec(process.execPath, [cli, "browser-session", "open", "--site-url", "http://127.0.0.1:1", "--capture-failed-bodies"]), (error: { stderr: string }) => {
    assert.match(error.stderr, /require --capture network/)
    return true
  })
  await assert.rejects(exec(process.execPath, [cli, "browser-session", "open", "--site-url", "http://127.0.0.1:1", "--capture", "network", "--capture-body-url", "/(/"]), (error: { stderr: string }) => {
    assert.match(error.stderr, /invalid capture body URL regex/)
    return true
  })
})
