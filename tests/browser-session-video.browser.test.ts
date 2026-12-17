import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { PNG } from "pngjs"
import { browserFfmpegPath } from "../packages/runtime-playground/src/browser-video.js"

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, "../packages/cli/dist/index.js")

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-session-video-"))
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html")
    const path = new URL(req.url ?? "/", "http://fixture.test").pathname
    if (path === "/capture") {
      res.end(`<title>Capture fixture</title>${Array.from({ length: 6 }, (_, index) => `<script src="/resource-${index}.js?sample=private-query-value"></script>`).join("")}<script>
        fetch('/blocked', { method: 'POST', body: 'private-body-value' }).catch(() => {});
        fetch('/pending').then(() => { document.title = 'Capture fixture ready'; document.body.innerHTML = '<p id="ready">Ready</p>'; });
      </script>`)
    } else if (path === "/pending") {
      res.write("A response that remains open until the context closes.")
    } else if (path.endsWith(".js")) {
      res.setHeader("content-type", "application/javascript")
      res.setHeader("Set-Cookie", "sample=private-cookie-value")
      res.end("for (let i = 0; i < 10000; i++) Math.sqrt(i);")
    } else if (path === "/solid-color") {
      res.end(`<title>Solid green</title><body style="margin:0;height:100vh;background:rgb(0,255,0)"></body>`)
    } else if (path === "/cursor") {
      // The marker flips only if a visible overlay exists in this document.
      res.end(`<style>body{margin:0;background:white}button{position:absolute;left:100px;top:100px;width:100px;height:60px;background:white;color:transparent;border:0} #bottom{margin-top:2000px;height:20px}</style>
        <button onclick="document.title = getComputedStyle(document.querySelector('browser-presentation-root')).display === 'none' ? 'Hidden' : 'Visible'">Target</button><div id="bottom">Bottom</div>`)
    } else {
      res.end(`<title>${path === "/next" ? "Second page" : "First page"}</title><a href="/next">Next page</a>`)
    }
  })
  const lookup = ["--registry", root, "--session-id", "video-test"]
  let closed = false
  async function run(command: string, ...args: string[]) {
    const result = await exec(process.execPath, [cli, "browser-session", command, ...args, "--json"], { timeout: 45_000 })
    return JSON.parse(result.stdout)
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
  const openArgs = [...lookup, "--site-url", `http://127.0.0.1:${address.port}`, "--artifacts", root]
  return {
    root, openArgs, lookup, run,
    close: async () => {
      try {
        return await run("close", ...lookup)
      } finally {
        closed = true
      }
    },
  }
}

async function open(t: TestContext, flags: string[]) {
  const { root, run, lookup, openArgs, close } = await fixture(t)
  const opened = await run("open", ...openArgs, ...flags)
  assert.equal(opened.status, "open", JSON.stringify(opened))
  return {
    root,
    act: (...steps: object[]) => run("act", ...lookup, "--steps-json", JSON.stringify(steps)),
    steps: () => run("steps", ...lookup),
    observe: () => run("observe", ...lookup, "--screenshot"),
    close,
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
  assert.equal(first.timing, undefined)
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

test("default video fills the viewport at DPR 2", { timeout: 60_000 }, async (t) => {
  const ffmpeg = await browserFfmpegPath("video frame test").catch(() => undefined)
  if (!ffmpeg) return t.skip("ffmpeg unavailable")
  const session = await open(t, ["--capture", "video", "--url", "/solid-color", "--arg", "viewport=640x400", "--arg", "device-scale-factor=2"])
  await session.act({ kind: "pause", durationMs: 600 })
  const { video } = await session.close()
  assert.deepEqual([video.width, video.height], [640, 400])
  assert.deepEqual(video.viewport, { width: 640, height: 400 })
  assert.equal(video.device_scale_factor, 2)

  const frame = join(session.root, "frame.png")
  await exec(ffmpeg, ["-hide_banner", "-loglevel", "error", "-sseof", "-0.2", "-i", join(session.root, video.path), "-frames:v", "1", "-threads", "1", frame])
  const png = PNG.sync.read(await readFile(frame))
  assert.deepEqual([png.width, png.height], [640, 400])
  const offset = (200 * png.width + 600) * 4
  const [red, green, blue] = png.data.subarray(offset, offset + 3)
  // Allow small shifts from lossy encoding and YUV conversion, but not gray padding.
  assert.ok(red < 16 && green > 239 && blue < 16, `Expected green at (600, 200), got rgb(${red}, ${green}, ${blue})`)
})

test("recording cursor survives navigation and stays out of step and observation PNGs", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "video", "--cursor", "--arg", "viewport=400x300", "--arg", "device-scale-factor=2"])
  const act = await session.act(
    { kind: "navigate", url: "/cursor" },
    { kind: "click", text: "Target", marker: "tap" },
    { kind: "pause", durationMs: 650 },
    { kind: "screenshot", name: "clean" },
  )
  assert.equal(act.title, "Visible")
  assert.deepEqual(act.interactive, [{ kind: "button", label: "Target" }])
  const observation = await session.observe()
  assert.deepEqual(await readFile(join(session.root, act.steps[3].screenshot)), await readFile(join(session.root, observation.screenshot.artifact_path)))
  const png = PNG.sync.read(await readFile(join(session.root, act.steps[3].screenshot)))
  // The arrow (black pixels) would extend down and right of the button center.
  const screenshotBox = (x: number, y: number) => (y * png.width + x) * 4
  assert.deepEqual([png.width, png.height], [800, 600])
  assert.equal(png.data[screenshotBox(307, 269)], 255)
  const steps = await session.steps()
  assert.deepEqual(steps.replay_steps.map(({ kind }: { kind: string }) => kind), ["navigate", "navigate", "click", "pause", "screenshot"])
  const scroll = await session.act({ kind: "scroll", selector: "#bottom", block: "end", durationMs: 200 })
  assert.ok(scroll.steps[0].duration_ms >= 200)
  const result = await session.close()
  const timeline = JSON.parse(await readFile(join(session.root, result.files.video_timeline), "utf8"))
  assert.deepEqual(timeline.viewport, { width: 400, height: 300 })
  assert.equal(timeline.device_scale_factor, 2)
  assert.deepEqual([timeline.video.width, timeline.video.height], [400, 300])
  assert.deepEqual(timeline.steps.map(({ act, index, kind }: { act: number; index: number; kind: string }) => [act, index, kind]), [
    [0, 0, "navigate"], [1, 0, "navigate"], [1, 1, "click"], [1, 2, "pause"], [1, 3, "screenshot"], [3, 0, "scroll"],
  ])
  assert.equal(timeline.steps[2].marker, "tap")
  assert.deepEqual(timeline.steps[2].pointer, { x: 150, y: 130, video_x: 150, video_y: 130 })
  assert.ok(timeline.steps[3].endMs - timeline.steps[3].startMs >= 640)
  assert.equal(timeline.navigations[1].path, "/cursor")
})

test("take chunks steps and publishes video even when a subsequent step fails", { timeout: 60_000 }, async (t) => {
  const { root, openArgs, run } = await fixture(t)
  const file = join(root, "steps.json")
  await writeFile(file, JSON.stringify([
    ...Array.from({ length: 10 }, () => ({ kind: "pause", durationMs: 25 })),
    { kind: "screenshot" },
    { kind: "expect", selector: "#missing", state: "visible", timeout: "100ms" },
    { kind: "navigate", url: "https://not-in-scope.test/" },
  ]))
  await assert.rejects(run("take", ...openArgs, "--capture", "video", "--steps-file", file), asyncErrorWithTake)
  function asyncErrorWithTake(error: { stdout: string; code: number }) {
    const result = JSON.parse(error.stdout)
    assert.equal(error.code, 1)
    assert.equal(result.take.steps, 13)
    assert.equal(result.take.passed, 11)
    assert.equal(result.take.failed_step_index, 11)
    assert.equal(result.screenshots.length, 1)
    assert.equal(result.video.media_type, "video/webm")
    return true
  }
  const timeline = JSON.parse(await readFile(join(root, "browser-session/video-timeline.json"), "utf8"))
  assert.equal(timeline.steps.at(-1).status, "failed")
  assert.equal(timeline.steps.at(-1).act, 2)
})

test("take applies navigation scope before running the next step", { timeout: 60_000 }, async (t) => {
  const { root, openArgs, run } = await fixture(t)
  const file = join(root, "steps.json")
  await writeFile(file, JSON.stringify([
    { kind: "pause", durationMs: 200 },
    { kind: "navigate", url: "https://not-in-scope.test/" },
    { kind: "screenshot" },
  ]))
  await assert.rejects(run("take", ...openArgs, "--capture", "video", "--steps-file", file), (error: { stdout: string; code: number }) => {
    const result = JSON.parse(error.stdout)
    assert.equal(error.code, 1)
    assert.equal(result.take.passed, 1)
    assert.equal(result.take.failed_step_index, 1)
    assert.match(result.take.error, /outside the session navigation scope/)
    assert.deepEqual(result.screenshots, [])
    assert.equal(result.video.media_type, "video/webm")
    return true
  })
})

test("take publishes faststart H.264 MP4 when libx264 is available", { timeout: 60_000 }, async (t) => {
  const ffmpeg = await browserFfmpegPath("MP4 test", { libx264: true }).catch(() => undefined)
  if (!ffmpeg) return t.skip("ffmpeg with libx264 unavailable")
  const { root, openArgs, run } = await fixture(t)
  const file = join(root, "steps.json")
  await writeFile(file, JSON.stringify([{ kind: "pause", durationMs: 300 }]))
  const result = await run("take", ...openArgs, "--capture", "video", "--video-size", "321x201", "--video-format", "mp4", "--steps-file", file)
  assert.deepEqual(result.take, { steps: 1, passed: 1 })
  assert.equal(result.video.media_type, "video/mp4", JSON.stringify(result.video))
  assert.equal(result.video.path, "browser-session/video.mp4")
  const bytes = await readFile(join(root, result.video.path))
  assert.equal(bytes.subarray(4, 8).toString(), "ftyp")
  assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"))
  assert.equal(bytes.length, result.video.size_bytes)
  assert.equal(createHash("sha256").update(bytes).digest("hex"), result.video.sha256)
  const { stderr } = await exec(ffmpeg, ["-hide_banner", "-i", join(root, result.video.path), "-f", "null", "-"])
  assert.match(stderr, new RegExp(`Video: h264.*yuv420p.*${result.video.width}x${result.video.height}`))
  const timeline = JSON.parse(await readFile(join(root, result.files.video_timeline), "utf8"))
  assert.equal(timeline.video.media_type, "video/mp4")
  assert.equal(timeline.video.durationMs, result.video.durationMs)
})

test("captures session diagnostics across CLI calls", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture=network,performance,cpu-profile", "--capture", "network"])
  const act = await session.act({ kind: "navigate", url: "/capture" }, { kind: "waitFor", selector: "#ready", timeoutMs: 5_000 })
  assert.equal(act.title, "Capture fixture ready")
  assert.ok(act.timing.act_duration_ms > 0)
  assert.ok(act.timing.request_count >= 7)
  assert.ok(act.timing.transfer_bytes > 0)
  assert.equal(act.timing.slowest_requests.length, 5)
  for (const request of act.timing.slowest_requests) {
    assert.doesNotMatch(request.path, /[?#]/)
    assert.ok(request.status === 200 || request.status === null)
    assert.ok(request.duration_ms >= request.wait_ms)
  }
  const result = await session.close()
  assert.equal(result.errors, undefined, JSON.stringify(result.errors))
  const readCapture = async (key: string, name: string) => {
    assert.equal(result.files[key], `browser-session/${name}`)
    const contents = await readFile(join(session.root, result.files[key]), "utf8")
    assert.doesNotMatch(contents, /private-query-value|private-cookie-value|private-body-value/)
    return contents
  }
  const network = (await readCapture("network", "network.jsonl")).trim().split("\n").map((line) => JSON.parse(line))
  assert.ok(network.some((entry) => new URL(entry.url).pathname === "/"), "includes the open navigation")
  assert.ok(network.some((entry) => entry.url.includes("sample=") && entry.status === 200))
  assert.ok(network.some((entry) => entry.url.endsWith("/blocked") && entry.type === "requestfailed"))
  assert.ok(network.some((entry) => entry.url.endsWith("/pending") && entry.pending && entry.status === 200))
  const waterfall = JSON.parse(await readCapture("waterfall", "waterfall.json"))
  assert.equal(waterfall.log.version, "1.2")
  assert.equal(waterfall.log.entries.length, network.length)
  assert.ok(waterfall.log.entries.some((entry: { timings: { wait: number } }) => entry.timings.wait > 0))
  const performance = JSON.parse(await readCapture("performance", "performance.json"))
  assert.ok(Object.keys(performance.final.cdpMetrics).length > 0)
  assert.ok(performance.final.resources.count >= 6)
  assert.ok(JSON.parse(await readCapture("cpu_profile", "cpu-profile.cpuprofile")).nodes.length > 0)
  assert.ok(JSON.parse(await readCapture("cpu_profile_summary", "cpu-profile-summary.json")).totals.samples > 0)
})

test("performance alone provides act timing without writing network or CPU artifacts", { timeout: 60_000 }, async (t) => {
  const session = await open(t, ["--capture", "performance"])
  const act = await session.act({ kind: "click", text: "Next page" })
  assert.ok(act.timing.request_count > 0)
  assert.ok(act.timing.transfer_bytes > 0)
  const result = await session.close()
  assert.equal(result.errors, undefined, JSON.stringify(result.errors))
  assert.equal(result.files.performance, "browser-session/performance.json")
  assert.equal(result.files.network, undefined)
  assert.equal(result.files.waterfall, undefined)
  assert.equal(result.files.cpu_profile, undefined)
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
