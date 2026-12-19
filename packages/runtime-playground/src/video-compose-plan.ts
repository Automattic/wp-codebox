import { BROWSER_SESSION_VIDEO_TIMELINE_SCHEMA } from "./browser-session-video.js"
import { MAX_COMPOSE_MS, VideoComposeError, type VideoComposeCardTemplate, type VideoComposeSpec } from "./video-compose-spec.js"
import { mergeVideoRanges, type VideoCut } from "./video-edit.js"

interface SourceStep {
  startMs: number
  endMs: number
  pointer?: { x: number; y: number }
  /** A waitFor step: the page is loading or working, so idle compression treats it as a gap. */
  wait?: boolean
}

export interface ComposeSource {
  width: number
  height: number
  durationMs: number
  truncated: boolean
  steps: SourceStep[]
  /** Main-frame navigations in recording time, as path-only text; entries that do not parse are skipped. */
  navigations?: Array<{ atMs: number; path: string }>
}

export function readComposeSource(value: unknown): ComposeSource {
  const data = value as { schema?: unknown; video?: Record<string, unknown>; navigations?: unknown; steps?: Array<{ kind?: unknown; startMs?: unknown; endMs?: unknown; pointer?: { video_x?: unknown; video_y?: unknown } }> } | null
  const video = data?.video
  const valid = (n: unknown, min: number, max: number): n is number => typeof n === "number" && Number.isFinite(n) && n >= min && n <= max
  if (data?.schema !== BROWSER_SESSION_VIDEO_TIMELINE_SCHEMA || !video || !valid(video.width, 1, 8192) || !Number.isInteger(video.width) || !valid(video.height, 1, 8192) || !Number.isInteger(video.height) || !valid(video.durationMs, 1, Number.MAX_SAFE_INTEGER)) {
    throw new VideoComposeError("invalid-input", `Recording timeline must use ${BROWSER_SESSION_VIDEO_TIMELINE_SCHEMA} and have valid video dimensions and durationMs.`)
  }
  if (!Array.isArray(data.steps) || data.steps.length > 1000) throw new VideoComposeError("invalid-input", "Recording timeline must have a steps array of at most 1000 entries.")
  const { width, height, durationMs } = video
  const steps = data.steps.map((step, index) => {
    if (!valid(step?.startMs, 0, durationMs) || !valid(step?.endMs, step.startMs, durationMs)) {
      throw new VideoComposeError("invalid-input", `Recording timeline step ${index} has an invalid startMs or endMs.`)
    }
    const pointer = step.pointer
    if (pointer !== undefined && (!valid(pointer?.video_x, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) || !valid(pointer?.video_y, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))) {
      throw new VideoComposeError("invalid-input", `Recording timeline step ${index} has invalid pointer video_x or video_y.`)
    }
    return { startMs: step.startMs, endMs: step.endMs, ...(pointer && { pointer: { x: pointer.video_x as number, y: pointer.video_y as number } }), ...(step.kind === "waitFor" && { wait: true }) }
  })
  // Display-only text for the address bar; a malformed entry only loses its address change.
  const navigations = (Array.isArray(data.navigations) ? data.navigations.slice(0, 1000) : []).flatMap((entry: { atMs?: unknown; path?: unknown } | null) =>
    valid(entry?.atMs, 0, durationMs) && typeof entry.path === "string" && entry.path.startsWith("/") ? [{ atMs: entry.atMs, path: entry.path }] : [])
  return { width, height, durationMs, truncated: video.truncated === true, steps, navigations }
}

/** At most this many address changes in one scene; later ones keep the last address shown. */
export const MAX_SCENE_ADDRESSES = 8

/** "wordpress.com/pricing": the host and the path without its query, fragment or trailing slash, as one line of 80. */
export function frameAddress(host: string, path: string): string {
  const address = `${host}${path.split(/[?#]/, 1)[0].replace(/\/+$/, "")}`.replace(/\s+/g, " ")
  return [...address].length > 80 ? `${[...address].slice(0, 79).join("")}…` : address
}

interface Timing {
  speed: number
  gaps: VideoCut[]
  /** Each gap's own speedup: idle.speedup, or more for a gap longer than idle.max_gap_ms allows. */
  speedups: number[]
}

/** Stretches of a scene where no action runs, scene-relative; a waitFor step is waiting, not acting, so it is idle too. */
export function idleGaps(from: number, to: number, steps: SourceStep[], minGap: number): VideoCut[] {
  const active = mergeVideoRanges(steps.filter((s) => !s.wait && s.startMs < to && s.endMs > from).map((s) => [Math.max(from, s.startMs), Math.min(to, s.endMs)]))
  const gaps: VideoCut[] = []
  let start = from
  for (const [nextStart, nextEnd] of [...active, [to, to]]) {
    if (nextStart - start >= minGap) gaps.push([start - from, nextStart - from])
    start = nextEnd
  }
  return gaps
}

/** Each gap plays at idle.speedup, or faster when that would still leave it longer than maxGap ms on screen. */
export function gapSpeedups(gaps: VideoCut[], speedup: number, speed: number, maxGap?: number): number[] {
  return gaps.map(([a, b]) => maxGap === undefined ? speedup : Math.max(speedup, (b - a) / speed / maxGap))
}

export function retimedMs(ms: number, { speed, gaps, speedups }: Timing): number {
  const saved = gaps.reduce((total, [a, b], i) => total + clamp(ms - a, 0, b - a) * (1 - 1 / speedups[i]), 0)
  return (ms - saved) / speed
}

/** Pans between follow targets take this long, ending as the action starts, or less when actions are closer. */
export const FOLLOW_PAN_MS = 700
/** A follow camera holds still for an action within this fraction of the visible width or height of its centre. */
export const FOLLOW_DEADZONE = 0.3
/** A follow scene tracks at most this many actions; later ones keep the camera where it is. */
export const MAX_FOLLOW_TARGETS = 60

export interface ComposeScene {
  from: number
  to: number
  timing: Timing
  frames: number
  overlap: number
  /** The browser chrome plates this scene shows: an index into plan.addresses from each output frame on. */
  chrome: Array<{ frame: number; address: number }>
  caption?: string
  zoom?: { x: number; y: number; scale: number; start: number; end: number; lead: number; tail: number }
  /** A held zoom that eases in over `lead` ms, then pans to each target, arriving at `at` (output ms) over `pan` ms. */
  follow?: { scale: number; lead: number; targets: Array<{ x: number; y: number; at: number; pan: number }> }
}

export function composePlan(spec: VideoComposeSpec, source: ComposeSource) {
  const { width, fps, aspect } = spec.output
  const ratios = { "16:9": 9 / 16, "9:16": 16 / 9, "1:1": 1, "4:5": 5 / 4, source: source.height / source.width }
  const height = 2 * Math.round(width * ratios[aspect] / 2)
  if (height < 2 || height > 2160 || width * height > 8_294_400) {
    throw new VideoComposeError("invalid-spec", `Output is ${width}×${height}; it must fit within 3840×2160 and 8,294,400 pixels. Reduce output.width.`)
  }
  const even = (n: number) => 2 * Math.floor(n / 2)
  const padding = spec.frame.style === "none" ? 0 : spec.frame.padding
  const chrome = spec.frame.style === "browser" ? Math.max(26, even(Math.min(width, height) * 0.046)) : 0
  const fit = Math.min((width - 2 * padding) / source.width, (height - 2 * padding - chrome) / source.height)
  const w = even(source.width * fit + 1e-8)
  const h = even(source.height * fit + 1e-8)
  if (w < 2 || h < 2) throw new VideoComposeError("invalid-spec", "frame.padding leaves no room for the video and browser chrome at this output size.")
  const window = { w, h, x: even((width - w) / 2), y: even((height - h - chrome) / 2) + chrome, chrome }
  const smooth = spec.transitions === "smooth"
  const frames = (ms: number) => Math.max(1, Math.round(ms * fps / 1000))
  const ms = (count: number) => Math.round(count * 1000 / fps * 1000) / 1000
  const warnings: string[] = source.truncated ? ["The source recording was truncated."] : []
  const inputs = spec.scenes ?? [{ from: { ms: 0 }, to: { ms: source.durationMs }, speed: 1, zoom: undefined, caption: undefined }]
  // A fixed url is one address; a host follows the page the recording shows.
  const follow = spec.frame.style === "browser" && spec.frame.host !== ""
  const navigations = follow ? [...source.navigations ?? []].sort((a, b) => a.atMs - b.atMs) : []
  const addresses: string[] = [follow ? spec.frame.host : spec.frame.url]
  const addressAt = (ms: number) => {
    let shown: (typeof navigations)[number] | undefined
    for (const entry of navigations) if (entry.atMs <= ms) shown = entry
    const address = shown ? frameAddress(spec.frame.host, shown.path) : spec.frame.host
    const known = addresses.indexOf(address)
    return known >= 0 ? known : addresses.push(address) - 1
  }
  const scenes: ComposeScene[] = inputs.map((scene, index) => {
    function resolve(ref: typeof scene.from, edge: "from" | "to"): number {
      if (ref.step !== undefined) {
        const step = source.steps[ref.step]
        if (!step) throw new VideoComposeError("invalid-spec", `scenes[${index}].${edge}.step ${ref.step} does not exist in timeline.steps.`)
        return edge === "from" ? step.startMs : step.endMs
      }
      if (ref.ms > source.durationMs) throw new VideoComposeError("invalid-spec", `scenes[${index}].${edge}.ms exceeds the source duration (${source.durationMs} ms).`)
      return ref.ms
    }
    const from = resolve(scene.from, "from")
    const to = resolve(scene.to, "to")
    if (to <= from) throw new VideoComposeError("invalid-spec", `scenes[${index}].to must be after from.`)
    const gaps = spec.idle ? idleGaps(from, to, source.steps, spec.idle.min_gap_ms) : []
    const timing = { speed: scene.speed, gaps, speedups: gapSpeedups(gaps, spec.idle?.speedup ?? 1, scene.speed, spec.idle?.max_gap_ms) }
    const duration = retimedMs(to - from, timing)
    let zoom: ComposeScene["zoom"]
    let camera: ComposeScene["follow"]
    if (scene.zoom?.to === "follow" && scene.zoom.scale > 1) {
      const pointed = source.steps.filter((step) => step.pointer && step.startMs >= from && step.startMs < to)
      if (!pointed.length) warnings.push(`Scene ${index + 1}: zoom skipped because no step has a recorded pointer.`)
      else {
        if (pointed.length > MAX_FOLLOW_TARGETS) warnings.push(`Scene ${index + 1}: the camera follows only the first ${MAX_FOLLOW_TARGETS} actions.`)
        // The camera centre stays where the crop can show it, and moves only for an action outside the middle
        // of the current view, so a run of actions in one dialog holds still instead of drifting.
        const scale = scene.zoom.scale
        const centre = (value: number, extent: number) => clamp(value / extent, 0.5 / scale, 1 - 0.5 / scale)
        const deadzone = FOLLOW_DEADZONE / scale
        let previous = 0
        const targets: NonNullable<ComposeScene["follow"]>["targets"] = []
        for (const step of pointed.slice(0, MAX_FOLLOW_TARGETS)) {
          const x = centre(step.pointer!.x, source.width)
          const y = centre(step.pointer!.y, source.height)
          const last = targets.at(-1)
          if (last && Math.abs(x - last.x) <= deadzone && Math.abs(y - last.y) <= deadzone) continue
          const at = retimedMs(step.startMs - from, timing)
          targets.push({ x, y, at, pan: last ? Math.max(0, Math.min(FOLLOW_PAN_MS, at - previous)) : 0 })
          previous = at
        }
        camera = { scale, lead: Math.min(600, duration / 2), targets }
      }
    } else if (scene.zoom && scene.zoom.to !== "follow" && scene.zoom.scale > 1) {
      const focus = scene.zoom.to
      const pointerStep = focus === "pointer" ? source.steps.find((step) => step.pointer && step.startMs < to && (step.startMs >= from || step.endMs > from)) : undefined
      const target = focus === "pointer" ? pointerStep?.pointer : focus
      if (!target) warnings.push(`Scene ${index + 1}: zoom skipped because no step has a recorded pointer.`)
      else {
        const start = pointerStep ? retimedMs(Math.max(0, pointerStep.startMs - from), timing) : duration / 2
        const end = pointerStep ? retimedMs(Math.min(to, pointerStep.endMs) - from, timing) : start
        zoom = {
          x: clamp(target.x / source.width, 0, 1), y: clamp(target.y / source.height, 0, 1), scale: scene.zoom.scale,
          start, end, lead: Math.min(start, 600), tail: Math.min(duration - end, 600),
        }
        // When a scene begins or ends on its focus step, keep maximum zoom at that edge.
      }
    }
    const count = frames(duration)
    const chrome = [{ frame: 0, address: follow ? addressAt(from) : 0 }]
    for (const entry of navigations) {
      if (entry.atMs <= from || entry.atMs >= to) continue
      const frame = Math.min(count - 1, Math.round(retimedMs(entry.atMs - from, timing) * fps / 1000))
      const address = addressAt(entry.atMs)
      if (address === chrome.at(-1)!.address) continue
      if (chrome.length === MAX_SCENE_ADDRESSES) {
        warnings.push(`Scene ${index + 1}: the address bar shows only its first ${MAX_SCENE_ADDRESSES} pages.`)
        break
      }
      // Several changes in one output frame show the last.
      if (chrome.at(-1)!.frame === frame) chrome.pop()
      if (chrome.at(-1)?.address !== address) chrome.push({ frame, address })
    }
    return { from, to, timing, frames: count, caption: scene.caption, zoom, follow: camera, overlap: 0, chrome }
  })
  let cursor = 0
  const range = (start: number, end: number) => ({ start_ms: ms(start), end_ms: ms(end) })
  const cards: Array<{ kind: "intro" | "outro"; template: VideoComposeCardTemplate; title: string; subtitle: string; output: ReturnType<typeof range> }> = []
  const introFrames = spec.intro ? frames(spec.intro.duration_ms) : 0
  const outroFrames = spec.outro ? frames(spec.outro.duration_ms) : 0
  if (spec.intro) cards.push({ kind: "intro", template: spec.intro.template, title: spec.intro.title, subtitle: spec.intro.subtitle, output: range(cursor, cursor += introFrames) })
  const entries = scenes.map((scene, index) => {
    if (smooth && index > 0) scene.overlap = Math.min(frames(300), Math.floor((scenes[index - 1].frames - 1) / 2), Math.floor((scene.frames - 1) / 2))
    cursor -= scene.overlap
    const output = range(cursor, cursor += scene.frames)
    return {
      index, source: { start_ms: scene.from, end_ms: scene.to }, output,
      ...(follow ? { addresses: scene.chrome.map((entry) => ({ output_ms: ms(cursor - scene.frames + entry.frame), address: addresses[entry.address] })) } : {}),
      ...(scene.caption ? { caption: { text: scene.caption, output } } : {}),
      ...(scene.overlap ? { transition_in: range(cursor - scene.frames, cursor - scene.frames + scene.overlap) } : {}),
    }
  })
  if (spec.outro) cards.push({ kind: "outro", template: spec.outro.template, title: spec.outro.title, subtitle: spec.outro.subtitle, output: range(cursor, cursor += outroFrames) })
  if (spec.music?.energy && spec.music.energy.length > scenes.length) warnings.push(`music.energy lists ${spec.music.energy.length} energies for ${scenes.length} scenes; the extra entries are ignored.`)
  if (ms(cursor) > MAX_COMPOSE_MS) throw new VideoComposeError("invalid-spec", `Output duration ${ms(cursor)} ms exceeds the 180 s limit.`)
  return {
    width, height, fps, window, scenes, addresses, introFrames, outroFrames, warnings, totalFrames: cursor,
    timeline: { schema: "wp-codebox/video-compose-timeline/v1", width, height, fps, duration_ms: ms(cursor), scenes: entries, cards },
  }
}

/** Where the composed cut's cards, scenes and pointer actions land in output time, for the score to follow. */
export function composeMusicCues(plan: ComposePlan, source: ComposeSource) {
  const card = (kind: "intro" | "outro") => {
    const found = plan.timeline.cards.find((entry) => entry.kind === kind)
    return found && { start: found.output.start_ms, end: found.output.end_ms }
  }
  const clicks = plan.timeline.scenes.flatMap((entry, index) => {
    const scene = plan.scenes[index]!
    return source.steps
      .filter((step) => step.pointer && step.startMs >= scene.from && step.startMs < scene.to)
      .map((step) => entry.output.start_ms + retimedMs(step.startMs - scene.from, scene.timing))
  })
  return {
    durationMs: plan.timeline.duration_ms,
    intro: card("intro"),
    outro: card("outro"),
    scenes: plan.timeline.scenes.map((entry) => ({ start: entry.output.start_ms, end: entry.output.end_ms })),
    clicks,
  }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function cubicEase(progress: number): number {
  const x = clamp(progress, 0, 1)
  return x * x * (3 - 2 * x)
}

export function cubicEaseExpression(progress: string): string {
  const x = `clip(${progress},0,1)`
  return `(${x}*${x}*(3-2*${x}))`
}

export const zoomCropExpression = (extent: string, focus: number | string) => `clip(${extent}*(${focus}-0.5/zoom),0,${extent}-${extent}/zoom)`

export type ComposePlan = ReturnType<typeof composePlan>
