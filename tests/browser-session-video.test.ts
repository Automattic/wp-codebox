import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { Video } from "playwright"
import { BROWSER_PAUSE_MAX_MS, validateBrowserInteractionScript } from "../packages/runtime-core/src/browser-interaction.js"
import { assertBrowserSessionDisplay, assertBrowserSessionTakeSteps } from "../packages/runtime-playground/src/browser-session.js"
import { BROWSER_SESSION_MAX_TAKE_STEPS } from "../packages/runtime-playground/src/browser-session-contract.js"
import { browserSessionStepClass } from "../packages/runtime-playground/src/browser-session-contract.js"
import { BrowserSessionVideo } from "../packages/runtime-playground/src/browser-session-video.js"
import { BROWSER_VIDEO_MAX_PIXELS, browserVideoSize } from "../packages/runtime-playground/src/browser-video.js"

const viewport = { width: 400, height: 300 }

test("pause is an observe step and requires bounded integer milliseconds", () => {
  assert.equal(browserSessionStepClass("pause"), "observe")
  for (const durationMs of [0, 1500, BROWSER_PAUSE_MAX_MS]) {
    assert.equal(validateBrowserInteractionScript([{ kind: "pause", durationMs }]).valid, true)
  }
  for (const durationMs of [-1, 0.5, BROWSER_PAUSE_MAX_MS + 1, undefined, "1500"]) {
    assert.equal(validateBrowserInteractionScript([{ kind: "pause", durationMs }]).valid, false)
  }
})

test("both forms of scroll bound animation duration", () => {
  for (const target of [{ selector: "#target" }, { position: "bottom" }, { by: { x: 0, y: 200 } }]) {
    for (const durationMs of [0, BROWSER_PAUSE_MAX_MS]) {
      assert.equal(validateBrowserInteractionScript([{ kind: "scroll", ...target, durationMs }]).valid, true)
    }
    for (const durationMs of [-1, Infinity, BROWSER_PAUSE_MAX_MS + 1]) {
      assert.equal(validateBrowserInteractionScript([{ kind: "scroll", ...target, durationMs }]).valid, false)
    }
  }
})

test("session display, take, and video pixel bounds", () => {
  assert.doesNotThrow(() => assertBrowserSessionDisplay({ width: 200, height: 3840 }, 3))
  for (const dims of [{ width: 199, height: 200 }, { width: 400, height: 3841 }]) {
    assert.throws(() => assertBrowserSessionDisplay(dims, 1), /viewport.*200 and 3840/)
  }
  for (const dpr of [0.9, 3.1, NaN]) assert.throws(() => assertBrowserSessionDisplay(viewport, dpr), /device-scale-factor.*1 and 3/)
  assert.doesNotThrow(() => assertBrowserSessionTakeSteps(Array(BROWSER_SESSION_MAX_TAKE_STEPS)))
  assert.throws(() => assertBrowserSessionTakeSteps(Array(BROWSER_SESSION_MAX_TAKE_STEPS + 1)), /at most 200/)
  assert.throws(() => assertBrowserSessionTakeSteps({}), /array/)
  assert.deepEqual(browserVideoSize(undefined, viewport), viewport)
  const explicit = { width: 800, height: 600 }
  assert.deepEqual(browserVideoSize(explicit, viewport), explicit)
  const size = browserVideoSize(undefined, { width: 3840, height: 3840 })!
  assert.equal(size.width, size.height)
  assert.ok(size.width * size.height <= BROWSER_VIDEO_MAX_PIXELS)
})

test("timeline includes every status, clips offsets and scales the pointer", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "session-timeline-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const video = await BrowserSessionVideo.create(root, { width: 800, height: 600 }, { viewport, device_scale_factor: 2 }, {})
  video.stepEnd(15, { act: 1, index: 0, kind: "hover", status: "passed", pointer: { x: 30, y: 51 } })
  video.stepEnd(300, { act: 1, index: 1, kind: "expect", status: "failed" })
  const summary = { path: "video.webm", media_type: "video/webm" as const, viewport, device_scale_factor: 2, width: 800, height: 600, durationMs: 200, truncated: true, markers: [], size_bytes: 7, sha256: "hash" }
  const timeline = video.timeline(summary)
  assert.ok(timeline.steps[0].endMs >= 15 && timeline.steps[0].endMs <= 200)
  assert.deepEqual(timeline, {
    schema: "wp-codebox/browser-session-video-timeline/v1",
    video: { path: "video.webm", media_type: "video/webm", width: 800, height: 600, durationMs: 200, truncated: true },
    viewport, device_scale_factor: 2,
    steps: [
      { act: 1, index: 0, kind: "hover", status: "passed", startMs: 15, endMs: timeline.steps[0].endMs, pointer: { x: 30, y: 51, video_x: 30, video_y: 51 } },
      { act: 1, index: 1, kind: "expect", status: "failed", startMs: 200, endMs: 200 },
    ],
  })
  const smallerTimeline = video.timeline({ ...summary, width: 300, height: 150 })
  assert.deepEqual(smallerTimeline.steps[0].pointer, { x: 30, y: 51, video_x: 15, video_y: 25.5 })
})

test("publishes the bounded WebM when ffmpeg lacks libx264", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "session-mp4-fallback-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, "source.webm")
  const ffmpeg = join(root, "ffmpeg")
  await writeFile(source, "fake-webm")
  // Exercise finalization without needing a real encoder or recorder.
  await writeFile(ffmpeg, `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args.includes('-encoders')) console.log(' V..... libvpx-vp9');
    else if (args.includes('-t')) require('node:fs').copyFileSync(args[args.indexOf('-i') + 1], args.at(-1));
    else { console.error('Duration: 00:00:00.04\\nStream #0:0: Video: vp9, yuv420p, 400x300'); process.exitCode = 1; }
  `, { mode: 0o755 })
  const env = { FFMPEG_PATH: ffmpeg, PATH: root, PLAYWRIGHT_BROWSERS_PATH: root }
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key]
    process.env[key] = value
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
  }
  const video = await BrowserSessionVideo.create(root, viewport, { viewport, device_scale_factor: 1 }, { format: "mp4" })
  const recording = { path: async () => source } as Video
  const page = { video: () => recording, _connection: { toImpl: () => ({ screencast: { _clients: new Map([[{ gracefulClose: async () => {} }, null]]) } }) } }
  await video.attach(page as never, { on: () => {} } as never)
  await new Promise((done) => setTimeout(done, 50))
  await video.stop()
  const result = await video.finalize(root, "video.webm")
  assert.equal(result.path, "video.webm")
  if (!result.path) assert.fail(result.error)
  assert.equal(result.media_type, "video/webm")
  assert.equal(result.format_fallback?.requested, "mp4")
  assert.match(result.format_fallback?.reason ?? "", /requires an ffmpeg with libx264/)
  assert.equal(await readFile(join(root, result.path), "utf8"), "fake-webm")
})
