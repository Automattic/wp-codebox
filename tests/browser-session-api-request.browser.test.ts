import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, test } from "node:test"
import { promisify } from "node:util"

import { BROWSER_API_REQUEST_HEADER_ALLOWLIST } from "../packages/runtime-playground/src/browser-api-request.js"
import { type BrowserSession, BrowserSessionStepRefusedError, openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"

const execFileAsync = promisify(execFile)
const cliEntry = join(resolve(import.meta.dirname, ".."), "packages/cli/dist/index.js")

// The page sets an HttpOnly session cookie that only the browser context holds; nothing leaves loopback.
const PAGE = `<!doctype html><html><head><title>API stub</title></head><body><h1>API stub</h1></body></html>`

let root: string
let server: Server
let siteUrl: string
let port: number
const received: Array<{ method: string; url: string; cookie?: string }> = []
const opened: BrowserSession[] = []

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wp-codebox-api-request-"))
  server = createServer((req, res) => {
    received.push({ method: req.method ?? "", url: req.url ?? "", ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}) })
    req.resume()
    const url = new URL(req.url ?? "/", "http://stub")
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "stub_session=s3cr3t-cookie; Path=/; HttpOnly" })
      res.end(PAGE)
      return
    }
    if (url.pathname === "/api/me") {
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "rotated=also-secret; Path=/", "x-wp-total": "1", "x-secret-header": "hidden" })
      res.end(JSON.stringify({ logged_in: (req.headers.cookie ?? "").includes("stub_session=s3cr3t-cookie"), user: "ada", token: "tok-should-not-leak", nonce: "nonce-should-not-leak" }))
      return
    }
    if (url.pathname === "/rest/v1.1/sites/missing.example") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ code: 404, headers: [{ name: "Content-Type", value: "application/json" }], body: { error: "unknown_blog", message: "Unknown blog" } }))
      return
    }
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: "http://elsewhere.invalid/escape" })
      res.end()
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not_found" }))
  })
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()))
  const address = server.address()
  port = typeof address === "object" && address ? address.port : 0
  siteUrl = `http://127.0.0.1:${port}/`
})

after(async () => {
  await Promise.all(opened.map(async (session) => await session.close().catch(() => undefined)))
  await new Promise<void>((resolveClose) => server?.close(() => resolveClose()))
  server?.closeAllConnections?.()
  await rm(root, { recursive: true, force: true })
})

async function open(options: Omit<Parameters<typeof openBrowserSession>[0], "target">): Promise<BrowserSession> {
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), ...options })
  opened.push(session)
  return session
}

test("apiRequest reads through the session's cookies, redacts the response, and lands in the network log", { timeout: 120_000 }, async () => {
  const artifacts = join(root, "session-api")
  const session = await open({ artifactsDirectory: artifacts, startUrl: "/", capture: ["network"], args: [`allow-host=localhost`] })
  assert.equal(session.grants.apiRequest, true, "apiRequest is on by default")
  received.length = 0

  const observation = await session.act([
    { kind: "apiRequest", url: "/api/me", as: "me" },
    { kind: "apiRequest", url: `${siteUrl}rest/v1.1/sites/missing.example?http_envelope=1`, as: "site-lookup" },
    { kind: "apiRequest", url: "/redirect" },
    { kind: "apiRequest", url: "/api/me", method: "HEAD" },
    { kind: "apiRequest", url: `http://localhost:${port}/api/me`, as: "declared-host" },
  ])
  assert.equal(observation.ok, true, observation.error)
  assert.equal(observation.title, "API stub", "apiRequest does not navigate the page")
  const [me, lookup, redirect, head, declared] = observation.steps.map(({ output }) => {
    assert.ok(output && "status" in output)
    return output
  })

  assert.equal(me?.as, "me")
  assert.equal(me?.status, 200)
  assert.deepEqual(me?.body, { logged_in: true, user: "ada", token: "[redacted]", nonce: "[redacted]" })
  assert.equal(me?.headers["x-wp-total"], "1")
  assert.ok(Object.keys(me?.headers ?? {}).every((name) => (BROWSER_API_REQUEST_HEADER_ALLOWLIST as readonly string[]).includes(name)))
  assert.equal(me?.headers["set-cookie"], undefined)
  assert.equal(me?.headers["x-secret-header"], undefined)

  assert.equal(lookup?.status, 200)
  assert.equal(lookup?.envelopeStatus, 404)
  assert.deepEqual((lookup?.body as { body?: unknown }).body, { error: "unknown_blog", message: "Unknown blog" })

  assert.equal(redirect?.status, 302, "redirects are reported, not followed")
  assert.equal(redirect?.ok, false)
  assert.equal(head?.method, "HEAD")
  assert.equal(head?.body, null)
  assert.equal(declared?.status, 200)

  assert.ok(received.every((request) => request.method === "GET" || request.method === "HEAD"))
  assert.ok(received.some((request) => request.url === "/api/me" && request.cookie?.includes("stub_session=s3cr3t-cookie")), "the session's cookies were sent")
  assert.ok(!received.some((request) => request.url.includes("escape")))
  assert.doesNotMatch(JSON.stringify(observation), /s3cr3t-cookie|also-secret|tok-should-not-leak|nonce-should-not-leak/)

  const closed = await session.close()
  assert.ok(closed.files.network)
  const network = (await readFile(join(artifacts, closed.files.network), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const apiRecords = network.filter((record) => record.resourceType === "apiRequest")
  assert.equal(apiRecords.length, 5)
  assert.ok(apiRecords.some((record) => record.apiRequest?.as === "site-lookup" && record.apiRequest?.envelopeStatus === 404))
  const ledger = await readFile(join(artifacts, closed.files.ledger), "utf8")
  assert.doesNotMatch(ledger, /s3cr3t-cookie|tok-should-not-leak/)
})

test("apiRequest is refused for undeclared hosts, non-read methods, and deny-api-request; read-only sessions allow it", { timeout: 120_000 }, async () => {
  const readOnly = await open({ artifactsDirectory: join(root, "session-read-only"), startUrl: "/", interactive: false })
  const read = await readOnly.act([{ kind: "apiRequest", url: "/api/me" }])
  assert.equal(read.ok, true, read.error)
  const output = read.steps[0].output
  assert.ok(output && "status" in output)
  assert.equal(output.status, 200)

  await assert.rejects(readOnly.act([{ kind: "apiRequest", url: `http://localhost:${port}/api/me` }]), (error: unknown) => {
    assert.ok(error instanceof BrowserSessionStepRefusedError)
    assert.equal(error.diagnostic.requires, "api-request-host")
    assert.match(error.message, /host-not-allowed/)
    return true
  })
  await assert.rejects(readOnly.act([{ kind: "apiRequest", url: "/api/me", method: "POST" }]), (error: unknown) => {
    assert.ok(error instanceof BrowserSessionStepRefusedError)
    assert.equal(error.diagnostic.requires, "valid-step")
    return true
  })

  const denied = await open({ artifactsDirectory: join(root, "session-denied"), startUrl: "/", args: ["deny-api-request=true"] })
  assert.equal(denied.grants.apiRequest, false)
  await assert.rejects(denied.act([{ kind: "apiRequest", url: "/api/me" }]), (error: unknown) => {
    assert.ok(error instanceof BrowserSessionStepRefusedError)
    assert.equal(error.diagnostic.requires, "allow-api-request")
    return true
  })
})

test("browser-session CLI returns evaluate output and honors --deny-api-request", { timeout: 120_000, skip: existsSync(cliEntry) ? false : "packages/cli is not built" }, async () => {
  const registry = join(root, "cli-registry")
  const run = async (args: string[]) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, "browser-session", ...args, "--json"], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
      return { code: 0, body: JSON.parse(stdout) }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return { code: failure.code ?? 1, body: failure.stdout ? JSON.parse(failure.stdout) : { stderr: failure.stderr } }
    }
  }
  const lookup = ["--registry", registry, "--session-id", "api_cli"]
  const artifacts = join(root, "cli-artifacts")
  const openResult = await run(["open", "--site-url", siteUrl, "--url", "/", "--registry", registry, "--artifacts", artifacts, "--session-id", "api_cli", "--idle-ttl", "2m", "--deny-api-request", "--allow-evaluate"])
  assert.equal(openResult.code, 0, JSON.stringify(openResult.body))
  const output = { as: "title", result: "API stub", bytes: 10, truncated: false }
  try {
    const evaluated = await run(["act", ...lookup, "--steps-json", JSON.stringify([{ kind: "evaluate", expression: "document.title", as: "title" }])])
    assert.equal(evaluated.code, 0, JSON.stringify(evaluated.body))
    assert.deepEqual(evaluated.body.steps[0].output, output)

    const refused = await run(["act", ...lookup, "--steps-json", JSON.stringify([{ kind: "apiRequest", url: "/api/me" }])])
    assert.equal(refused.code, 1)
    assert.equal(refused.body.diagnostics[0].code, "browser-session-step-refused")
    assert.match(JSON.stringify(refused.body), /allow-api-request/)
  } finally {
    const closed = await run(["close", ...lookup])
    assert.equal(closed.code, 0, JSON.stringify(closed.body))
    const ledger = JSON.parse(await readFile(join(artifacts, closed.body.files.ledger), "utf8"))
    assert.deepEqual(ledger.entries[0].results[0].output, output)
  }
})
