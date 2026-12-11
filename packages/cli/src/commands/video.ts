import { execFile } from "node:child_process"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"
import { demoClickLeadMs, demoEncodeArgs, demoLoadCuts, demoTrimmedTime, type VideoStep } from "../video-render.js"

const execFileAsync = promisify(execFile)
const USAGE = "Usage: wp-codebox video render (--artifacts <dir> | --summary <file> --steps <file> [--artifact-root <dir>]) --output <file.mp4> [--trim-loads [--load-keep-ms N] [--click-lead-ms N]] [--output-size WxH] [--fps N] [--max-seconds N] [--cover-marker NAME] [--stills] [--json]"

type VideoMarker = { name?: string; endMs: number }

export async function runVideoRenderCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    artifacts: { type: "string" },
    summary: { type: "string" },
    steps: { type: "string" },
    "artifact-root": { type: "string" },
    output: { type: "string" },
    "trim-loads": { type: "boolean" },
    "load-keep-ms": { type: "string" },
    "click-lead-ms": { type: "string" },
    "output-size": { type: "string" },
    fps: { type: "string" },
    "max-seconds": { type: "string" },
    "cover-marker": { type: "string" },
    stills: { type: "boolean" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  } })
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const { artifacts, summary: summaryFile, steps: stepsFile, "artifact-root": artifactRoot } = values
  let summaryPath: string
  let stepsPath: string
  let root: string
  if (artifacts && summaryFile === undefined && stepsFile === undefined && artifactRoot === undefined) {
    root = resolve(artifacts)
    summaryPath = resolve(root, "files/browser/action-summary.json")
    stepsPath = resolve(root, "files/browser/steps.jsonl")
  } else if (artifacts === undefined && summaryFile && stepsFile) {
    summaryPath = resolve(summaryFile)
    stepsPath = resolve(stepsFile)
    root = artifactRoot === undefined ? dirname(summaryPath) : resolve(artifactRoot)
  } else {
    throw new Error(USAGE)
  }
  if (!values.output || !/\.mp4$/i.test(values.output)) throw new Error("video render requires --output <file.mp4>.")
  if (!values["trim-loads"] && (values["load-keep-ms"] !== undefined || values["click-lead-ms"] !== undefined)) {
    throw new Error("--load-keep-ms and --click-lead-ms require --trim-loads.")
  }

  const output = resolve(values.output)
  const size = outputSize(values["output-size"])
  const fps = numberOption("fps", values.fps)
  const maxSeconds = numberOption("max-seconds", values["max-seconds"])
  const keepMs = numberOption("load-keep-ms", values["load-keep-ms"], true) ?? 600
  const explicitLeadMs = numberOption("click-lead-ms", values["click-lead-ms"], true)

  await runFfmpeg(["-version"], "checking availability")
  const summary = JSON.parse(await readFile(summaryPath, "utf8"))
  const video = recordingVideo(summary?.video)
  const input = resolve(root, video.path)
  if (!(await stat(input)).isFile()) throw new Error(`Recorded video is not a file: ${input}`)
  if (input === output || summaryPath === output || stepsPath === output) throw new Error("--output must not overwrite a recording input.")
  const steps = parseSteps(await readFile(stepsPath, "utf8"))
  const cuts = values["trim-loads"] ? demoLoadCuts(steps, keepMs, explicitLeadMs ?? demoClickLeadMs(summary.presentation)) : []
  const durationMs = demoTrimmedTime(video.durationMs, cuts)
  if (durationMs <= 0) throw new Error("No video remains after trimming. Try rendering without --trim-loads.")
  if (maxSeconds !== undefined && durationMs / 1000 > maxSeconds) {
    throw new Error(`Video runs ${durationMs / 1000}s after trimming (recorded ${video.durationMs / 1000}s), over the --max-seconds ${maxSeconds} limit.`)
  }
  const namedMarkers = video.markers.filter((marker): marker is VideoMarker & { name: string } => Boolean(marker.name))
  const coverMarker = namedMarkers.find((marker) => marker.name === values["cover-marker"])
  if (values["cover-marker"] !== undefined && !coverMarker) {
    throw new Error(`Cover marker '${values["cover-marker"]}' is missing from the recorded video.`)
  }

  await mkdir(dirname(output), { recursive: true })
  await runFfmpeg(demoEncodeArgs(input, output, { size, fps }, cuts), "encoding video")
  const stem = output.slice(0, -4)
  const extract = async (marker: VideoMarker & { name: string }, path: string) => {
    const timeMs = demoTrimmedTime(Math.min(video.durationMs, marker.endMs + 700), cuts)
    await writeMarkerFrame(output, path, timeMs)
    return { marker: marker.name, path, timeMs }
  }
  const cover = coverMarker ? await extract(coverMarker, `${stem}-cover.png`) : null
  const stills = []
  if (values.stills) {
    for (const [index, marker] of namedMarkers.entries()) {
      stills.push(await extract(marker, `${stem}-marker-${index + 1}.png`))
    }
  }
  console.log(JSON.stringify({ schema: "wp-codebox/video-render/v1", path: output, sourceDurationMs: video.durationMs, durationMs, cuts, cover, stills }, null, 2))
  return 0
}

function numberOption(name: string, raw: string | undefined, allowZero = false): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!/^\d+(\.\d+)?$/.test(raw) || !Number.isFinite(value) || (!allowZero && value <= 0)) {
    throw new Error(`--${name} must be a ${allowZero ? "non-negative" : "positive"} number.`)
  }
  return value
}

function outputSize(raw?: string): { width: number; height: number } | undefined {
  if (raw === undefined) return undefined
  const match = /^(\d+)x(\d+)$/.exec(raw)
  const width = Number(match?.[1])
  const height = Number(match?.[2])
  if ([width, height].some((value) => !Number.isSafeInteger(value) || value <= 0 || value % 2 !== 0)) {
    throw new Error("--output-size must be WxH with positive even dimensions for yuv420p video.")
  }
  return { width, height }
}

function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function recordingVideo(video: { path?: unknown; durationMs?: unknown; markers?: unknown } | undefined): { path: string; durationMs: number; markers: VideoMarker[] } {
  if (typeof video?.path !== "string" || !video.path || !isOffset(video.durationMs) || video.durationMs === 0) {
    throw new Error("Recording summary must contain video.path and a positive video.durationMs.")
  }
  const markers = video.markers ?? []
  if (!Array.isArray(markers) || markers.some((marker) => !isOffset(marker?.endMs) || (marker.name !== undefined && typeof marker.name !== "string"))) {
    throw new Error("Recording video.markers must be an array of markers with endMs and optional names.")
  }
  return { path: video.path, durationMs: video.durationMs, markers }
}

function parseSteps(text: string): VideoStep[] {
  return text.split("\n").flatMap((line, index) => {
    if (!line.trim()) return []
    try {
      const step = JSON.parse(line)
      const offset = step?.videoOffsetMs
      if (typeof step?.kind !== "string" || (offset !== undefined && (!isOffset(offset?.startMs) || !isOffset(offset?.endMs)))) {
        throw new Error("expected a step with kind and optional videoOffsetMs")
      }
      return [step]
    } catch (error) {
      throw new Error(`Invalid recording step at line ${index + 1}: ${String(error)}`)
    }
  })
}

async function writeMarkerFrame(input: string, path: string, timeMs: number): Promise<void> {
  const png = ["-frames:v", "1", "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1"]
  const prefix = ["-v", "error"]
  let frame = await runFfmpeg([...prefix, "-ss", (timeMs / 1000).toFixed(3), "-i", input, ...png], "extracting marker frame")
  if (!frame.length) {
    // Capture clocks and encoded frame timestamps can differ, and the 700ms
    // settle offset can put an end marker past the final frame. Use the last frame.
    frame = await runFfmpeg([...prefix, "-sseof", "-1", "-i", input, "-vf", "reverse", ...png], "extracting last frame")
  }
  if (!frame.length) throw new Error(`ffmpeg returned no frame for ${path}.`)
  await writeFile(path, frame)
}

async function runFfmpeg(args: string[], operation: string): Promise<Buffer> {
  try {
    const result = await execFileAsync("ffmpeg", args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    return result.stdout
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: Buffer }
    if (failure.code === "ENOENT") throw new Error("Video rendering requires ffmpeg on PATH. Install ffmpeg and retry.")
    throw new Error(`ffmpeg failed while ${operation}: ${failure.stderr?.toString().trim() || failure.message}`)
  }
}
