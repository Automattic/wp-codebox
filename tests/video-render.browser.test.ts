import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { runBrowserActionsCommand } from "../packages/runtime-playground/src/browser-actions-runner.js"
import { wordpressRuntimeSpec } from "../scripts/test-kit.js"

const cli = fileURLToPath(new URL("../packages/cli/src/index.ts", import.meta.url))
const ffmpegAvailable = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0

function render(args: string[], env = process.env) {
  return spawnSync(process.execPath, ["--import", "tsx", cli, "video", "render", ...args], { encoding: "utf8", env, timeout: 30_000 })
}

test("video render gives an actionable error when ffmpeg is missing", () => {
  const result = render(["--artifacts", "unused", "--output", "unused.mp4"], { ...process.env, PATH: "" })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /requires ffmpeg on PATH/)
  assert.equal(result.stdout, "")
})

test("video render turns a browser-actions recording into an MP4, cover and named stills", { skip: !ffmpegAvailable && "ffmpeg is not on PATH" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-video-render-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const httpServer = createServer((_request, response) => {
    response.setHeader("content-type", "text/html")
    response.end('<!doctype html><title>Render fixture</title><button onclick="document.body.style.background=\'blue\'">Ready</button>')
  })
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve())))
  const address = httpServer.address()
  assert(address && typeof address === "object")
  const url = `http://127.0.0.1:${address.port}`

  await runBrowserActionsCommand({
    artifactRoot: root,
    runtimeSpec: wordpressRuntimeSpec({ commands: ["wordpress.browser-actions"] }),
    server: { serverUrl: url, playground: { async run() { return { text: "", exitCode: 0 } } }, async [Symbol.asyncDispose]() {} },
    spec: { command: "wordpress.browser-actions", args: [] },
    plan: {
      capture: new Set(["steps", "video"]),
      requestedEnvironment: { viewport: { width: 320, height: 240 } },
      videoSize: { width: 320, height: 240 },
      steps: [
        { kind: "navigate", url, waitFor: "load" },
        { kind: "waitFor", waitFor: "duration", duration: "800ms" },
        { kind: "click", selector: "button", marker: "button ready" },
        { kind: "waitFor", waitFor: "duration", duration: "800ms", marker: "../finished" },
      ],
      stepTimeoutMs: 2_000,
      totalTimeoutMs: 10_000,
      networkSettleTimeoutMs: 100,
      maxDomSnapshotElements: 20,
    },
  })

  const output = join(root, "demo.mp4")
  const options = ["--output", output, "--trim-loads", "--load-keep-ms", "100", "--click-lead-ms", "0", "--output-size", "160x120", "--fps", "20"]
  const rendered = render(["--artifacts", root, ...options, "--cover-marker", "button ready", "--stills"])
  assert.equal(rendered.status, 0, rendered.stderr)
  const summary = JSON.parse(rendered.stdout)
  assert.equal(summary.schema, "wp-codebox/video-render/v1")
  assert.equal(summary.path, output)
  assert.equal(summary.cuts.length, 1)
  assert.equal(summary.cuts[0][0], 0)
  assert(summary.cuts[0][1] >= 100)
  assert.equal(summary.durationMs, summary.sourceDurationMs - summary.cuts[0][1])
  assert.equal(summary.cover.marker, "button ready")
  assert.deepEqual(summary.stills.map((still: { marker: string }) => still.marker), ["button ready", "../finished"])
  for (const image of [summary.cover, ...summary.stills]) {
    const png = await readFile(image.path)
    assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a")
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [160, 120])
  }
  const decoded = spawnSync("ffmpeg", ["-hide_banner", "-i", output, "-f", "null", "-"], { encoding: "utf8", timeout: 10_000 })
  assert.equal(decoded.status, 0, decoded.stderr)
  assert.match(decoded.stderr, /Video: h264[^\n]*yuv420p[^\n]*160x120[^\n]*20 fps/)

  const { video } = JSON.parse(await readFile(join(root, "files/browser/action-summary.json"), "utf8"))
  const closeSummary = join(root, "files/close-summary.json")
  await writeFile(closeSummary, JSON.stringify({ video }))
  const explicit = ["--summary", closeSummary, "--steps", join(root, "files/browser/steps.jsonl"), "--artifact-root", root, ...options]
  const limited = render([...explicit, "--max-seconds", "0.1"])
  assert.equal(limited.status, 1, limited.stderr)
  assert.match(limited.stderr, /after trimming.*over the --max-seconds 0\.1 limit/)
  const accepted = render([...explicit, "--max-seconds", String(summary.durationMs / 1000)])
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(JSON.parse(accepted.stdout).durationMs, summary.durationMs)
})
