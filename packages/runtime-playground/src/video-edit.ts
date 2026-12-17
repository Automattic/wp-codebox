import { execFile } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { promisify } from "node:util"
import type { VideoCut } from "@automattic/wp-codebox-core/internals"
export { demoEncodeArgs, type VideoCut, type VideoEncodeOptions } from "@automattic/wp-codebox-core/internals"

export type VideoStep = {
  kind: string
  waitFor?: string
  videoOffsetMs?: { startMs: number; endMs: number }
}

type VideoPresentation = {
  motion?: { moveDurationMs?: number }
  clickFeedback?: false | { enabled?: boolean }
}

export function demoClickLeadMs(presentation?: VideoPresentation): number {
  const move = presentation?.motion?.moveDurationMs ?? 0
  const feedback = presentation?.clickFeedback
  // A presented click can spend time gliding and playing feedback before navigation starts.
  return Math.max(0, (Number.isFinite(move) ? move : 0) + (feedback === false || feedback?.enabled === false ? 0 : 250))
}

const LOAD_STATES = new Set(["load", "domcontentloaded", "networkidle"])

function waitsOnLoad(step?: VideoStep): boolean {
  return step?.kind === "waitFor" && LOAD_STATES.has(step.waitFor ?? "")
}

function waitsForDuration(step?: VideoStep): boolean {
  return step?.kind === "waitFor" && step.waitFor === "duration"
}

function startsTransition(step?: VideoStep): boolean {
  return step?.kind === "click" || step?.kind === "navigate"
}

export function demoLoadCuts(steps: readonly VideoStep[], keepMs = 600, clickLeadMs = 0): VideoCut[] {
  const cuts: VideoCut[] = []
  for (const [index, step] of steps.entries()) {
    const offset = step.videoOffsetMs
    if (!offset || offset.endMs <= offset.startMs) continue
    // Demo pacing can insert a single settle wait between a navigating click and its load wait.
    const navigatingClick = step.kind === "click" && (waitsOnLoad(steps[index + 1]) || (waitsForDuration(steps[index + 1]) && waitsOnLoad(steps[index + 2])))
    if (step.kind !== "navigate" && !waitsOnLoad(step) && !navigatingClick) continue

    const previous = steps[index - 1]
    const continuesTransition = waitsOnLoad(step) && (startsTransition(previous) || waitsOnLoad(previous) || (waitsForDuration(previous) && startsTransition(steps[index - 2])))
    const start = continuesTransition ? offset.startMs : offset.startMs + (navigatingClick ? clickLeadMs : 0) + keepMs
    if (offset.endMs - start > 50) cuts.push([start, offset.endMs])
  }

  // Start on the loaded page, or at the first recorded step if there is no load.
  const firstStart = steps.find((step) => step.videoOffsetMs)?.videoOffsetMs?.startMs ?? 0
  if (firstStart > 50) cuts.push([0, firstStart])
  const firstLoad = steps.find((step) => {
    const offset = step.videoOffsetMs
    return offset && offset.endMs > offset.startMs && (step.kind === "navigate" || waitsOnLoad(step))
  })?.videoOffsetMs
  if (firstLoad && firstLoad.endMs + keepMs > 50) cuts.push([0, firstLoad.endMs + keepMs])

  return mergeVideoRanges(cuts)
}

export function mergeVideoRanges(ranges: readonly VideoCut[]): VideoCut[] {
  const merged: VideoCut[] = []
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

/** Map source time to the trimmed timeline using sorted, merged cuts. */
export function demoTrimmedTime(ms: number, cuts: readonly VideoCut[]): number {
  let removed = 0
  for (const [start, end] of cuts) {
    if (ms >= end) removed += end - start
    else if (ms > start) return start - removed
  }
  return ms - removed
}

const exec = promisify(execFile)

export async function runFfmpeg(args: string[], operation: string, binary = "ffmpeg"): Promise<Buffer> {
  try {
    const result = await exec(binary, args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    return result.stdout
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: Buffer }
    if (failure.code === "ENOENT") throw new Error("Video rendering requires ffmpeg on PATH. Install ffmpeg and retry.")
    throw new Error(`ffmpeg failed while ${operation}: ${failure.stderr?.toString().trim() || failure.message}`)
  }
}

export async function writeMarkerFrame(input: string, path: string, timeMs: number, options: { binary?: string; width?: number } = {}): Promise<void> {
  const scale = options.width ? [`scale=${options.width}:'max(2,2*round(ih*${options.width}/iw/2))':flags=lanczos`] : []
  const extract = (seek: string[], filters: string[], operation: string) => runFfmpeg([
    "-v", "error", ...seek, "-i", input, ...(filters.length ? ["-vf", filters.join(",")] : []),
    "-frames:v", "1", "-c:v", "png", "-threads", "1", "-f", "image2pipe", "pipe:1",
  ], operation, options.binary)
  let frame = await extract(["-ss", (timeMs / 1000).toFixed(3)], scale, "extracting marker frame")
  if (!frame.length) {
    // Capture clocks and encoded timestamps can put a marker past the final frame.
    frame = await extract(["-sseof", "-1"], [...scale, "reverse"], "extracting last frame")
  }
  if (!frame.length) throw new Error(`ffmpeg returned no frame for ${path}.`)
  await writeFile(path, frame)
}
