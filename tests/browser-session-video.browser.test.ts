import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, "../packages/cli/dist/index.js")

async function open(t: TestContext, flags: string[]) {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-session-video-"))
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html")
    res.end(`<title>${req.url === "/next" ? "Second page" : "First page"}</title><a href="/next">Next page</a>`)
  })
  const lookup = ["--registry", root, "--session-id", "video-test"]
  let closed = false
  async function run(command: string, ...args: string[]) {
    const result = await exec(process.execPath, [cli, "browser-session", command, ...args, "--json"], { timeout: 45_000 })
    return JSON.parse(result.stdout)
  }
  t.after(async () => {
    if (!closed) await run("close", ...lookup).catch(() => undefined)
    await new Promise<void>((done) => server.close(() => done()))
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const opened = await run("open", ...lookup, "--site-url", `http://127.0.0.1:${address.port}`, "--artifacts", root, ...flags)
  assert.equal(opened.status, "open", JSON.stringify(opened))
  return {
    root,
    act: (...steps: object[]) => run("act", ...lookup, "--steps-json", JSON.stringify(steps)),
    close: async () => {
      try {
        return await run("close", ...lookup)
      } finally {
        closed = true
      }
    },
  }
}

async function checkVideo(root: string, video: { path: string; durationMs: number; media_type: string; size_bytes: number; sha256: string }) {
  assert.equal(video.path, "browser-session/video.webm")
  const bytes = await readFile(join(root, video.path))
  assert.equal(bytes.subarray(0, 4).toString("hex"), "1a45dfa3", "WebM EBML header")
  assert.ok(bytes.length > 0 && video.durationMs > 0)
  assert.equal(video.media_type, "video/webm")
  assert.equal(video.size_bytes, bytes.length)
  assert.equal(video.sha256, createHash("sha256").update(bytes).digest("hex"))
  assert.ok(!(await readdir(root)).some((name) => name.startsWith(".video-source-")))
}

test("records two acts across separate CLI processes", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "video", "--video-size", "640x400"])
  const first = await session.act({ kind: "click", text: "Next page", marker: "next" })
  assert.equal(first.title, "Second page")
  const second = await session.act({ kind: "back", marker: "return" })
  assert.equal(second.title, "First page")
  const result = await session.close()
  await checkVideo(session.root, result.video)
  assert.equal(result.video.truncated, false)
  assert.equal(result.video.width, 640)
  assert.equal(result.video.height, 400)
  assert.deepEqual(result.video.markers, [
    { index: 0, kind: "click", name: "next", ...first.steps[0].videoOffsetMs },
    { index: 1, kind: "back", name: "return", ...second.steps[0].videoOffsetMs },
  ])
  assert.ok(first.steps[0].videoOffsetMs.endMs <= second.steps[0].videoOffsetMs.startMs)
  assert.deepEqual(JSON.parse(await readFile(join(session.root, result.files.summary), "utf8")).video, result.video)
})

test("stops recording at the duration limit without changing the page or its history", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "video", "--video-max-duration", "2s"])
  const first = await session.act({ kind: "click", text: "Next page" })
  assert.equal(first.title, "Second page")
  await delay(2200)
  const second = await session.act({ kind: "back", marker: "after recording" })
  assert.equal(second.title, "First page")
  assert.equal(second.steps[0].videoOffsetMs, undefined)
  const result = await session.close()
  await checkVideo(session.root, result.video)
  assert.equal(result.video.truncated, true)
  assert.ok(result.video.durationMs <= 2000)
  assert.deepEqual(result.video.markers, [])
})

test("publishes a playable prefix within the byte limit", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "video", "--video-size", "320x200", "--video-max-bytes", "1800"])
  await session.act({ kind: "waitFor", waitFor: "duration", duration: "3s" })
  const result = await session.close()
  await checkVideo(session.root, result.video)
  assert.equal(result.video.truncated, true)
  assert.ok(result.video.size_bytes <= 1800)
})

test("reports a recording failure rather than a missing or empty file", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "video", "--video-max-bytes", "1"])
  await assert.rejects(session.close(), (error: { code: number; stdout: string }) => {
    assert.equal(error.code, 1)
    const { video } = JSON.parse(error.stdout)
    assert.match(video.error, /too small for a non-empty recording/)
    assert.equal(video.truncated, true)
    assert.equal(video.path, undefined)
    return true
  })
  assert.ok(!(await readdir(join(session.root, "browser-session"))).includes("video.webm"))
})

test("does not record by default", { timeout: 60_000 }, async (t) => {
  const session = await open(t, [])
  const act = await session.act({ kind: "click", text: "Next page", marker: "not recorded" })
  assert.equal(act.steps[0].videoOffsetMs, undefined)
  const result = await session.close()
  assert.equal(result.video, undefined)
  assert.ok(!(await readdir(session.root, { recursive: true })).some((name) => name.includes("video.webm") || name.startsWith(".video-source-")))
})
