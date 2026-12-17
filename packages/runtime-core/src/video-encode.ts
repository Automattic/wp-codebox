export type VideoCut = [startMs: number, endMs: number]

export interface VideoEncodeOptions {
  size?: { width: number; height: number }
  fps?: number
  padToEven?: boolean
}

export function demoEncodeArgs(input: string, output: string, options: VideoEncodeOptions, cuts: readonly VideoCut[] = []): string[] {
  const { size, fps, padToEven } = options
  const trim = cuts.length
    ? [`select='not(${cuts.map(([a, b]) => `between(t,${(a / 1000).toFixed(3)},${(b / 1000).toFixed(3)})`).join("+")})'`, "setpts=N/FRAME_RATE/TB"]
    : []
  const filters = [
    ...trim,
    ...(size ? [`scale=${size.width}:${size.height}:flags=lanczos`] : []),
    ...(fps ? [`fps=${fps}`] : []),
    ...(padToEven ? ["pad=ceil(iw/2)*2:ceil(ih/2)*2"] : []),
    "format=yuv420p",
  ]
  return ["-y", "-v", "error", "-i", input, "-vf", filters.join(","), ...silentH264Args(), output]
}

export function silentH264Args(crf = 18): string[] {
  return ["-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-movflags", "+faststart", "-an", "-abort_on", "empty_output"]
}
