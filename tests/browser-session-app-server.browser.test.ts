import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, "../packages/cli/dist/index.js")
const fixture = join(import.meta.dirname, "fixtures/browser-session-app-server.mjs")
const testOptions = { timeout: 60_000, skip: process.platform === "win32" ? "requires Unix process groups" : !existsSync(cli) ? "CLI is not built" : false }

async function run(...args: string[]) {
  try {
    const { stdout } = await exec(process.execPath, [cli, "browser-session", ...args, "--json"], { timeout: 45_000 })
    return { code: 0, body: JSON.parse(stdout) }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? 1, body: failure.stdout ? JSON.parse(failure.stdout) : { stderr: failure.stderr } }
  }
}

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
    throw error
  }
}

async function setup(t: TestContext, mode = "ready") {
  const socket = createServer()
  await new Promise<void>((ready, reject) => socket.once("error", reject).listen(0, "127.0.0.1", ready))
  const address = socket.address()
  assert.ok(address && typeof address === "object")
  await new Promise<void>((closed) => socket.close(() => closed()))
  const site = `http://127.0.0.1:${address.port}`
  // realpath: on macOS tmpdir() is under /var, which the server sees as /private/var.
  const root = await realpath(await mkdtemp(join(tmpdir(), "wp-codebox-app-server-")))
  const sessionFile = join(root, "browser-sessions", "fixture.json")
  const logPath = join(root, "artifacts", "serve.log")
  const argv = [process.execPath, fixture, String(address.port), mode, "; $(not-a-shell)"]
  const lookup = ["--session-file", sessionFile]
  t.after(async () => {
    try {
      if (existsSync(sessionFile)) {
        const record = JSON.parse(await readFile(sessionFile, "utf8"))
        if (record.status === "open") await run("close", ...lookup)
        else if (record.status === "starting" && record.pid && !pidGone(record.pid)) process.kill(record.pid, "SIGTERM")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const args = ["--registry", root, "--session-id", "fixture", "--artifacts", join(root, "artifacts"), "--site-url", site,
    "--serve-command", JSON.stringify(argv), "--serve-cwd", root, "--serve-env", "FIXTURE_LABEL=old", "--serve-env", "FIXTURE_LABEL=value=literal; $(not-a-shell)"]
  return { root, argv, logPath, sessionFile, lookup, site, args }
}

test("managed server becomes ready before navigation; status and close expose its lifecycle", testOptions, async (t) => {
  const { root, argv, logPath, lookup, site, args } = await setup(t, "stubborn")
  const opened = await run("open", ...args, "--serve-ready-url", `${site}/health`)
  assert.equal(opened.code, 0, JSON.stringify(opened.body))
  const { pid } = opened.body.server
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.deepEqual(opened.body.server, { pid, argv, logPath, state: "ready", exitCode: null, signal: null })
  assert.equal(opened.body.token, undefined)
  const logged = await readFile(logPath, "utf8")
  assert.ok(logged.includes(`fixture cwd=${root} label=value=literal; $(not-a-shell) arg=; $(not-a-shell)`))
  assert.match(logged, /health 503[\s\S]*health 404/)
  const workerPid = Number(logged.match(/worker pid=(\d+)/)?.[1])
  assert.ok(workerPid > 0 && !pidGone(workerPid))
  const status = await run("status", ...lookup)
  assert.deepEqual(status.body.server, opened.body.server)
  assert.equal(status.body.token, undefined)
  assert.doesNotMatch(JSON.stringify(status.body), /FIXTURE_LABEL/)
  const acted = await run("act", ...lookup, "--steps-json", JSON.stringify([{ kind: "click", text: "Next page" }, { kind: "waitFor", selector: "text=Second page" }]))
  assert.equal(acted.code, 0, JSON.stringify(acted.body))
  const observed = await run("observe", ...lookup)
  assert.equal(observed.body.path, "/next")
  assert.equal(observed.body.title, "Second page")
  const closed = await run("close", ...lookup)
  assert.equal(closed.code, 0, JSON.stringify(closed.body))
  assert.deepEqual(closed.body.server, { pid, argv, logPath, state: "exited", exitCode: null, signal: "SIGKILL" })
  assert.ok(pidGone(pid), "server PID must be gone when close returns")
  assert.ok(pidGone(workerPid), "the server's child must also be gone")
  const final = await run("status", ...lookup)
  assert.deepEqual(final.body.server, closed.body.server)
  assert.deepEqual(final.body.close.server, closed.body.server)
})

for (const { end, flags, reason } of [
  { end: "owner SIGTERM", flags: [], reason: "closed" },
  { end: "idle TTL", flags: ["--idle-ttl", "1s"], reason: "idle-timeout" },
  { end: "max lifetime", flags: ["--max-lifetime", "2s"], reason: "max-lifetime" },
]) {
  test(`${end} tears down the managed server`, testOptions, async (t) => {
    const { args, sessionFile, lookup } = await setup(t)
    const opened = await run("open", ...args, ...flags)
    assert.equal(opened.code, 0, JSON.stringify(opened.body))
    if (end === "owner SIGTERM") process.kill(opened.body.pid, "SIGTERM")
    for (let attempt = 0; attempt < 100; attempt++) {
      const record = JSON.parse(await readFile(sessionFile, "utf8"))
      if (record.status === "closed") break
      await delay(100)
    }
    const status = await run("status", ...lookup)
    assert.equal(status.body.close?.reason, reason, JSON.stringify(status.body))
    assert.equal(status.body.server.state, "exited")
    assert.equal(status.body.server.signal, "SIGTERM")
    assert.ok(pidGone(opened.body.server.pid), "server PID must be gone")
  })
}

for (const { mode, code, tail } of [
  { mode: "exit", code: "serve-exited", tail: /code 17[\s\S]*fixture exited early/ },
  { mode: "timeout", code: "serve-ready-timeout", tail: /health 503/ },
]) {
  test(`managed server open failure: ${code}`, testOptions, async (t) => {
    const { args, site } = await setup(t, mode)
    const opened = await run("open", ...args, "--serve-ready-url", `${site}/health`, "--serve-ready-timeout-ms", "1000")
    assert.equal(opened.code, 1)
    assert.equal(opened.body.status, "failed")
    assert.equal(opened.body.error.code, code)
    assert.match(opened.body.error.message, tail)
    assert.doesNotMatch(opened.body.error.message, /old output that must not appear/)
    assert.equal(opened.body.server.state, "exited")
    assert.equal(opened.body.server.exitCode, mode === "exit" ? 17 : null)
    assert.ok(pidGone(opened.body.server.pid))
  })
}

test("browser startup failure tears down the managed server", testOptions, async (t) => {
  const { args } = await setup(t)
  const opened = await run("open", ...args, "--url", "https://example.com/")
  assert.equal(opened.code, 1)
  assert.equal(opened.body.status, "failed")
  assert.equal(opened.body.error.code, "browser-session-step-refused")
  assert.equal(opened.body.server.state, "exited")
  assert.ok(pidGone(opened.body.server.pid))
})

test("serve flags reject missing or non-loopback URLs and malformed argv", testOptions, async () => {
  const command = ["--serve-command", JSON.stringify([process.execPath, fixture])]
  for (const [args, message] of [
    [["--playground", ...command], /require --site-url/],
    [["--serve-cwd", "."], /require --site-url/],
    [["--site-url", "https://example.com", ...command], /--site-url must be a loopback/],
    [["--site-url", "http://127.0.0.1", ...command, "--serve-ready-url", "https://example.com"], /--serve-ready-url must be a loopback/],
    [["--site-url", "http://127.0.0.1", "--serve-command", "node fixture.mjs"], /JSON array of strings/],
  ] as const) {
    const result = await run("open", ...args)
    assert.equal(result.code, 1)
    assert.match(JSON.stringify(result.body), message)
  }
})
