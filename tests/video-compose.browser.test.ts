import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { PNG } from "pngjs"
import { browserFfmpegPath } from "../packages/runtime-playground/src/browser-video.js"
import { writeMarkerFrame } from "../packages/runtime-playground/src/video-edit.js"

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, "../packages/cli/dist/index.js")

test("compose reports typed dependency failures", { timeout: 30_000 }, async (t) => {
  const binary = await browserFfmpegPath("compose test", { libx264: true }).catch(() => undefined)
  if (!binary) return t.skip("ffmpeg with libx264 unavailable")
  const root = await mkdtemp(join(tmpdir(), "video-compose-deps-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, "video.mp4"), "") // Dependencies are checked before decoding.
  await writeFile(join(root, "video-timeline.json"), JSON.stringify({
    schema: "wp-codebox/browser-session-video-timeline/v1", video: { width: 480, height: 270, durationMs: 1000 }, steps: [],
  }))
  const spec = join(root, "spec.json")
  await writeFile(spec, JSON.stringify({ schema: "wp-codebox/video-compose-spec/v1", output: { width: 480, fps: 30, aspect: "source" } }))
  for (const [ffmpeg, code, message] of [["", "ffmpeg-unavailable", /ffmpeg with libx264/], [binary, "chromium-unavailable", /playwright install chromium/]] as const) {
    await assert.rejects(exec(process.execPath, [cli, "video", "compose", "--artifacts", root, "--spec", spec, "--out", join(root, "out"), "--json"], {
      env: { ...process.env, PATH: "", FFMPEG_PATH: ffmpeg, PLAYWRIGHT_BROWSERS_PATH: root, WP_CODEBOX_BROWSER_CHANNEL: "" },
    }), (error: { stdout: string }) => {
      const output = JSON.parse(error.stdout)
      assert.match(output.message ?? output.error?.message, message)
      assert.equal(output.code ?? output.error?.code ?? output.details?.code, code)
      return true
    })
  }
})

test("compose renders a browser-session take in landscape and portrait", { timeout: 120_000 }, async (t) => {
  const binary = await browserFfmpegPath("compose test", { libx264: true }).catch(() => undefined)
  if (!binary) return t.skip("ffmpeg with libx264 unavailable")
  const root = await mkdtemp(join(tmpdir(), "video-compose-test-"))
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html")
    res.end(`<!doctype html><title>Compose fixture</title><style>
      body{margin:0;min-height:100vh;background:repeating-linear-gradient(90deg,#ffb300 0 28px,#005d9a 28px 71px)}
      button{position:absolute;top:50%;right:10%;font-size:24px}button+button{right:65%}
    </style><button onclick="document.title='Clicked once'">First</button><button onclick="document.title='Clicked twice';history.pushState(null,'','/plans/second/?ref=x')">Second</button>`)
  })
  t.after(async () => {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const run = async (...args: string[]) => JSON.parse((await exec(process.execPath, [cli, ...args, "--json"], { timeout: 60_000 })).stdout)
  const steps = join(root, "steps.json")
  const pause = { kind: "pause", durationMs: 1100 }
  await writeFile(steps, JSON.stringify([pause, { kind: "click", text: "First" }, pause, { kind: "click", text: "Second" }, pause]))
  const take = await run("browser-session", "take", "--site-url", `http://127.0.0.1:${address.port}`, "--capture", "video", "--arg", "viewport=480x270",
    "--registry", root, "--session-id", "compose-test", "--artifacts", root, "--steps-file", steps)
  assert.equal(take.take.passed, 5)
  const timelinePath = join(root, take.files.video_timeline)
  const timeline = JSON.parse(await readFile(timelinePath, "utf8"))
  const clicks = timeline.steps.flatMap((step: { kind: string; pointer?: object }, index: number) => {
    if (step.kind !== "click") return []
    assert.ok(step.pointer)
    return [index]
  })
  assert.equal(clicks.length, 2)
  const spec = join(root, "compose.json")
  for (const [aspect, height, fps] of [["16:9", 270, 30], ["9:16", 854, 60]] as const) {
    await writeFile(spec, JSON.stringify({
      schema: "wp-codebox/video-compose-spec/v1", output: { aspect, width: 480, fps },
      theme: { background: "#0b0b0f", accent: "#3858e9", text: "#ffffff", font: aspect === "16:9" ? "sans" : "serif" },
      // The portrait cut's address bar follows the take from / to /plans/second.
      frame: { style: "browser", padding: 14, radius: 12, shadow: true, ...(fps === 30 ? { url: "https://display-only.invalid" } : { host: "example.com" }) },
      intro: { title: "Choose a plan", subtitle: "A quick tour", duration_ms: 900 },
      outro: { title: "You're ready", duration_ms: 800 },
      scenes: [
        { from: { step: clicks[0] - 1 }, to: { step: clicks[0] + 1 }, caption: "<First plan>", zoom: { to: "pointer", scale: 1.9 } },
        // The portrait cut follows the pointer through its second scene and caps its waits.
        { from: { step: clicks[1] - 1 }, to: { step: clicks[1] + 1 }, caption: "Second plan", speed: 1.2, ...(fps === 60 ? { zoom: { to: "follow", scale: 1.5 } } : {}) },
      ],
      ...(fps === 60 ? { idle: { speedup: 2, min_gap_ms: 300, max_gap_ms: 400 } } : { music: { mood: "upbeat" } }),
      transitions: "smooth",
    }))
    const out = join(root, `composed-${fps}`)
    const input = fps === 30 ? ["--artifacts", root] : ["--video", join(root, take.video.path), "--timeline", timelinePath]
    const result = await run("video", "compose", ...input, "--spec", spec, "--out", out)
    assert.deepEqual([result.width, result.height, result.scenes, result.warnings], [480, height, 2, []])
    assert.match(result.sha256, /^[a-f0-9]{64}$/)
    assert.ok(result.size_bytes > 0)
    const composed = JSON.parse(await readFile(join(out, "composed-timeline.json"), "utf8"))
    assert.equal(composed.schema, "wp-codebox/video-compose-timeline/v1")
    assert.equal(composed.duration_ms, result.duration_ms)
    assert.equal(composed.cards.length, 2)
    assert.equal(composed.scenes[0].caption.text, "<First plan>")
    assert.ok(composed.scenes[1].transition_in)
    if (fps === 60) {
      assert.deepEqual(composed.scenes[0].addresses.map((entry: { address: string }) => entry.address), ["example.com"])
      assert.deepEqual(composed.scenes[1].addresses.map((entry: { address: string }) => entry.address), ["example.com", "example.com/plans/second"])
    } else assert.equal(composed.scenes[0].addresses, undefined)
    const decoded = await exec(binary, ["-hide_banner", "-i", result.path, "-f", "null", "-"])
    assert.match(decoded.stderr, new RegExp(`Video: h264[^\n]*yuv420p[^\n]*480x${height}[^\n]*${fps} fps`))
    // The landscape cut is scored; the portrait cut stays silent.
    if (fps === 30) {
      assert.match(decoded.stderr, /Audio: aac[^\n]*48000 Hz, stereo/)
      assert.deepEqual(composed.music, { mood: "upbeat", key: "D", mode: "major", bpm: result.music.bpm })
      assert.ok(result.music.bpm >= 93.6 && result.music.bpm <= 114.4)
    } else assert.doesNotMatch(decoded.stderr, /Audio:/)
    const [, hours, minutes, seconds] = /Duration: (\d+):(\d+):([\d.]+)/.exec(decoded.stderr)!
    assert.ok(Math.abs((Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000 - composed.duration_ms) <= 1000 / fps)
    const sheet = PNG.sync.read(await readFile(join(out, "storyboard.png")))
    assert.equal(sheet.width, 1010, "four thumbnails in a single row")

    async function frame(ms: number) {
      const path = join(out, "sample.png")
      await writeMarkerFrame(result.path, path, ms, { binary })
      return PNG.sync.read(await readFile(path)).data
    }
    const intro = await frame(650)
    let background = 0
    let bright = 0
    for (let i = 0; i < intro.length; i += 4) {
      const [r, g, b] = intro.subarray(i, i + 3)
      if (Math.abs(r - 11) < 5 && Math.abs(g - 11) < 5 && Math.abs(b - 15) < 5) background++
      if (r > 200 && g > 200 && b > 200) bright++
    }
    assert.ok(background > 0.8 * intro.length / 4 && bright > 100, "card has mostly theme background plus visible light text")
    const firstScene = composed.scenes[0]
    const before = await frame(firstScene.output.start_ms + 200)
    const zoom = await frame(firstScene.output.start_ms + timeline.steps[clicks[0]].startMs - firstScene.source.start_ms)
    let changed = 0
    // Sample inside the page, above the caption and away from the chrome and pointer.
    for (let y = height / 2 - 25; y < height / 2; y++) {
      for (let x = 80; x < 380; x++) {
        const i = (Math.floor(y) * 480 + x) * 4
        if (Math.abs(before[i] - zoom[i]) > 60) changed++
      }
    }
    assert.ok(changed > 1500, `expected a visible zoom crop; ${changed} sampled pixels changed`)
  }
})

test("motion cards render frame by frame with the brand logo and hand over to the page", { timeout: 120_000 }, async (t) => {
  const binary = await browserFfmpegPath("compose test", { libx264: true }).catch(() => undefined)
  if (!binary) return t.skip("ffmpeg with libx264 unavailable")
  const root = await mkdtemp(join(tmpdir(), "video-compose-motion-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  // A plain white recording: anything that is not white in a page frame came from compose.
  await exec(binary, ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=480x270:r=25:d=2", "-pix_fmt", "yuv420p", "-c:v", "libx264", join(root, "video.mp4")])
  await writeFile(join(root, "video-timeline.json"), JSON.stringify({
    schema: "wp-codebox/browser-session-video-timeline/v1", video: { width: 480, height: 270, durationMs: 2000 }, steps: [{ startMs: 100, endMs: 1900 }],
  }))
  // A solid accent-green logo, so its pixels are easy to find.
  const logo = join(root, "logo.svg")
  await writeFile(logo, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#00ff00"/></svg>')
  const spec = join(root, "spec.json")
  await writeFile(spec, JSON.stringify({
    schema: "wp-codebox/video-compose-spec/v1", output: { aspect: "16:9", width: 480, fps: 30 },
    theme: { background: "#0b0b0f", accent: "#3858e9", text: "#ffffff", font: "sans" },
    intro: { template: "prompt", title: "Build a site for my bakery", subtitle: "Tell it what you want", duration_ms: 2400 },
    outro: { template: "end", title: "Live in minutes", subtitle: "wordpress.com", duration_ms: 1500 },
  }))
  const out = join(root, "out")
  const result = JSON.parse((await exec(process.execPath, [cli, "video", "compose", "--artifacts", root, "--spec", spec, "--out", out, "--logo", logo, "--json"], { timeout: 90_000 })).stdout)
  const composed = JSON.parse(await readFile(join(out, "composed-timeline.json"), "utf8"))
  assert.deepEqual(composed.cards.map((card: { kind: string; template: string }) => [card.kind, card.template]), [["intro", "prompt"], ["outro", "end"]])
  assert.equal(result.duration_ms, composed.duration_ms)

  async function count(ms: number) {
    const path = join(out, "sample.png")
    await writeMarkerFrame(result.path, path, ms, { binary })
    const data = PNG.sync.read(await readFile(path)).data
    const totals = { light: 0, green: 0, blue: 0 }
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b] = data.subarray(i, i + 3)
      if (r > 200 && g > 200 && b > 200) totals.light++
      if (g > 180 && r < 90 && b < 90) totals.green++
      if (b > 180 && r < 110 && g < 140) totals.blue++
    }
    return totals
  }
  // The prompt types over time, its send button appears at the end, and the copy is gone when the page starts.
  const early = await count(700)
  const typed = await count(2000)
  assert.ok(typed.light > early.light + 200, `typing adds text: ${early.light} -> ${typed.light}`)
  assert.ok(typed.blue > early.blue + 50, `the accent send button pops in: ${early.blue} -> ${typed.blue}`)
  assert.ok(early.green > 20, "the brand mark shows on the prompt card")
  const handover = await count(2300)
  assert.ok(handover.light < typed.light / 4, "the intro copy fades out before the cut")
  const page = await count(2600)
  assert.ok(page.light > 480 * 270 / 2, "the page follows the intro")
  const end = await count(result.duration_ms - 100)
  assert.ok(end.green > 400, "the end card shows the logo large")
  assert.ok(end.blue > 300, "the end card shows its accent call to action")
})
