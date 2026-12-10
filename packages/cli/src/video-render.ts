export type VideoCut = [startMs: number, endMs: number]

export type VideoStep = {
  kind: string
  waitFor?: string
  videoOffsetMs?: { startMs: number; endMs: number }
}

type VideoPresentation = {
  motion?: { moveDurationMs?: number }
  clickFeedback?: false | { enabled?: boolean }
}

export type VideoEncodeOptions = {
  size?: { width: number; height: number }
  fps?: number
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

  cuts.sort((a, b) => a[0] - b[0])
  const merged: VideoCut[] = []
  for (const [start, end] of cuts) {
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

export function demoEncodeArgs(input: string, output: string, options: VideoEncodeOptions, cuts: readonly VideoCut[] = []): string[] {
  const { size, fps } = options
  const trim = cuts.length
    ? [`select='not(${cuts.map(([a, b]) => `between(t,${(a / 1000).toFixed(3)},${(b / 1000).toFixed(3)})`).join("+")})'`, "setpts=N/FRAME_RATE/TB"]
    : []
  const filters = [
    ...trim,
    ...(size ? [`scale=${size.width}:${size.height}:flags=lanczos`] : []),
    ...(fps ? [`fps=${fps}`] : []),
    "format=yuv420p",
  ]
  return ["-y", "-v", "error", "-i", input, "-vf", filters.join(","), "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-movflags", "+faststart", "-an", "-abort_on", "empty_output", output]
}
