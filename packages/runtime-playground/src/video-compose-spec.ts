import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { MUSIC_DEFAULTS, MUSIC_ENERGIES, MUSIC_KEYS, MUSIC_MOODS } from "./video-compose-music-choices.js"

export const VIDEO_COMPOSE_SPEC_SCHEMA = "wp-codebox/video-compose-spec/v1"
const SPEC_LIMIT = 64 * 1024
export const MAX_COMPOSE_MS = 180_000

export class VideoComposeError extends Error {
  constructor(readonly code: "invalid-spec" | "invalid-input" | "ffmpeg-unavailable" | "chromium-unavailable" | "compose-failed", message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "VideoComposeError"
  }
}

function invalid(field: string, message: string): never {
  throw new VideoComposeError("invalid-spec", `${field} ${message}.`)
}

function object(value: unknown, field: string, keys: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(field, "must be an object")
  for (const key of Object.keys(value)) {
    if (!keys.split(" ").includes(key)) invalid(field, `has unknown field ${JSON.stringify(key)}`)
  }
  return value as Record<string, unknown>
}

function number(value: unknown, field: string, min: number, max: number, integer = false): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    invalid(field, `must be a ${integer ? "whole" : "finite"} number from ${min} to ${max}`)
  }
  return value
}

function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || [...value].length > limit) invalid(field, `must be plain text of at most ${limit} characters`)
  return value
}

function oneOf<const T extends string>(value: unknown, field: string, ...choices: T[]): T {
  const found = choices.find((choice) => choice === value)
  if (found === undefined) invalid(field, `must be one of ${choices.join(", ")}`)
  return found
}

function color(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length !== 7 || !/^#[0-9a-f]{6}$/i.test(value)) invalid(field, "must be a #rrggbb color")
  return value
}

function point(value: unknown, field: string) {
  const ref = object(value, field, "step ms")
  if (Object.keys(ref).length !== 1) invalid(field, "must specify exactly one of step or ms")
  return "step" in ref ? { step: number(ref.step, `${field}.step`, 0, 999, true) }
    : { ms: number(ref.ms, `${field}.ms`, 0, Number.MAX_SAFE_INTEGER, true) }
}

export const VIDEO_COMPOSE_CARD_TEMPLATES = ["title", "kinetic", "prompt", "end"] as const
export type VideoComposeCardTemplate = typeof VIDEO_COMPOSE_CARD_TEMPLATES[number]

function card(value: unknown, field: string) {
  const data = object(value, field, "title subtitle duration_ms template")
  const template = data.template === undefined ? "title" as const : oneOf(data.template, `${field}.template`, ...VIDEO_COMPOSE_CARD_TEMPLATES)
  return {
    template,
    // A prompt card types its title into a prompt box, so it fits a sentence rather than a headline.
    title: text(data.title, `${field}.title`, template === "prompt" ? 140 : 60),
    subtitle: data.subtitle === undefined ? "" : text(data.subtitle, `${field}.subtitle`, 120),
    duration_ms: number(data.duration_ms, `${field}.duration_ms`, 800, 6000, true),
  }
}

function scene(value: unknown, index: number) {
  const field = `scenes[${index}]`
  const data = object(value, field, "from to caption zoom speed")
  const zoom = data.zoom === undefined ? undefined : object(data.zoom, `${field}.zoom`, "to scale")
  const target = zoom === undefined || zoom.to === "pointer" || zoom.to === "follow" ? undefined : object(zoom.to, `${field}.zoom.to`, "x y")
  return {
    from: point(data.from, `${field}.from`),
    to: point(data.to, `${field}.to`),
    caption: data.caption === undefined ? undefined : text(data.caption, `${field}.caption`, 140),
    zoom: zoom === undefined ? undefined : {
      // "pointer" pushes in on the scene's first action; "follow" holds the zoom and pans to each action in turn.
      to: target === undefined ? zoom.to as "pointer" | "follow" : {
        x: number(target.x, `${field}.zoom.to.x`, 0, Number.MAX_SAFE_INTEGER),
        y: number(target.y, `${field}.zoom.to.y`, 0, Number.MAX_SAFE_INTEGER),
      },
      scale: number(zoom.scale, `${field}.zoom.scale`, 1, 3),
    },
    speed: data.speed === undefined ? 1 : number(data.speed, `${field}.speed`, 0.5, 4),
  }
}

const MUSIC_NUMERALS = ["I", "II", "III", "IV", "V", "VI", "VII", "i", "ii", "iii", "iv", "v", "vi", "vii"] as const

function music(value: unknown) {
  const data = object(value, "music", "mood key mode tempo progression energy sfx")
  const mood = oneOf(data.mood, "music.mood", ...MUSIC_MOODS)
  const defaults = MUSIC_DEFAULTS[mood]
  const list = (items: unknown, field: string, max: number) => {
    if (!Array.isArray(items) || items.length < 1 || items.length > max) invalid(field, `must be an array of 1 to ${max} entries`)
    return items
  }
  if (data.sfx !== undefined && typeof data.sfx !== "boolean") invalid("music.sfx", "must be a boolean")
  return {
    mood,
    key: data.key === undefined ? defaults.key : oneOf(data.key, "music.key", ...MUSIC_KEYS),
    mode: data.mode === undefined ? defaults.mode : oneOf(data.mode, "music.mode", "major", "minor"),
    tempo: data.tempo === undefined ? defaults.tempo : number(data.tempo, "music.tempo", 60, 140, true),
    // Numerals name scale degrees; each chord takes its quality from the key and mode, so case is only a reading aid.
    progression: data.progression === undefined ? defaults.progression : list(data.progression, "music.progression", 8).map((numeral, index) => oneOf(numeral, `music.progression[${index}]`, ...MUSIC_NUMERALS)),
    // One energy per scene, in order; scenes past the list rise on their own.
    energy: data.energy === undefined ? undefined : list(data.energy, "music.energy", 40).map((energy, index) => oneOf(energy, `music.energy[${index}]`, ...MUSIC_ENERGIES)),
    sfx: data.sfx ?? true,
  }
}

export function validateVideoComposeSpec(value: unknown) {
  const data = object(value, "spec", "schema output theme frame intro outro scenes idle transitions music")
  if (data.schema !== VIDEO_COMPOSE_SPEC_SCHEMA) invalid("schema", `must be ${VIDEO_COMPOSE_SPEC_SCHEMA}`)
  const output = object(data.output, "output", "aspect width fps")
  const width = number(output.width, "output.width", 480, 3840, true)
  if (width % 2) invalid("output.width", "must be even for yuv420p")
  if (output.fps !== 30 && output.fps !== 60) invalid("output.fps", "must be 30 or 60")
  const theme = object(data.theme === undefined ? {} : data.theme, "theme", "background accent text font title_font title_weight")
  const frame = object(data.frame === undefined ? {} : data.frame, "frame", "style url host padding radius shadow")
  if (frame.shadow !== undefined && typeof frame.shadow !== "boolean") invalid("frame.shadow", "must be a boolean")
  if (frame.url !== undefined && frame.host !== undefined) invalid("frame", "takes url (a fixed address) or host (an address that follows the recording), not both")
  const scenes = data.scenes
  if (scenes !== undefined && (!Array.isArray(scenes) || scenes.length < 1 || scenes.length > 40)) {
    invalid("scenes", "must be an array of 1 to 40 scenes")
  }
  const idle = data.idle === undefined ? undefined : object(data.idle, "idle", "speedup min_gap_ms max_gap_ms")
  const font = theme.font === undefined ? "sans" as const : oneOf(theme.font, "theme.font", "sans", "serif", "mono")
  return {
    schema: VIDEO_COMPOSE_SPEC_SCHEMA,
    output: { width, fps: output.fps, aspect: oneOf(output.aspect, "output.aspect", "16:9", "9:16", "1:1", "4:5", "source") },
    theme: {
      background: theme.background === undefined ? "#0b0b0f" : color(theme.background, "theme.background"),
      accent: theme.accent === undefined ? "#3858e9" : color(theme.accent, "theme.accent"),
      text: theme.text === undefined ? "#ffffff" : color(theme.text, "theme.text"),
      font,
      // Titles can use their own face and a regular weight, as in brands that pair a display serif with a sans body.
      title_font: theme.title_font === undefined ? font : oneOf(theme.title_font, "theme.title_font", "sans", "serif", "mono"),
      title_weight: theme.title_weight === undefined ? "bold" as const : oneOf(theme.title_weight, "theme.title_weight", "bold", "regular"),
    },
    frame: {
      style: frame.style === undefined ? "none" as const : oneOf(frame.style, "frame.style", "none", "browser", "plain"),
      url: frame.url === undefined ? "" : text(frame.url, "frame.url", 80),
      // The address bar shows host plus the path on screen at each moment, from the recording's navigations.
      host: frame.host === undefined ? "" : text(frame.host, "frame.host", 80),
      padding: frame.padding === undefined ? 0 : number(frame.padding, "frame.padding", 0, 512, true),
      radius: frame.radius === undefined ? 16 : number(frame.radius, "frame.radius", 0, 128, true),
      shadow: frame.shadow ?? false,
    },
    intro: data.intro === undefined ? undefined : card(data.intro, "intro"),
    outro: data.outro === undefined ? undefined : card(data.outro, "outro"),
    scenes: scenes?.map(scene),
    idle: idle === undefined ? undefined : {
      speedup: number(idle.speedup, "idle.speedup", 1, 8),
      min_gap_ms: number(idle.min_gap_ms, "idle.min_gap_ms", 1, Number.MAX_SAFE_INTEGER, true),
      // A long wait (a spinner, a build) plays faster still, so it lasts at most this long on screen.
      max_gap_ms: idle.max_gap_ms === undefined ? undefined : number(idle.max_gap_ms, "idle.max_gap_ms", 100, 60_000, true),
    },
    transitions: data.transitions === undefined ? "smooth" as const : oneOf(data.transitions, "transitions", "smooth", "cut"),
    // An original score synthesized from these choices; without it the video stays silent.
    music: data.music === undefined ? undefined : music(data.music),
  }
}

export type VideoComposeSpec = ReturnType<typeof validateVideoComposeSpec>

export async function readVideoComposeSpec(path: string): Promise<VideoComposeSpec> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((cause: unknown) => {
    throw new VideoComposeError("invalid-spec", "Could not open the edit spec.", { cause })
  })
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) invalid("spec", "must be a regular file")
    if (metadata.size > SPEC_LIMIT) invalid("spec", "must be at most 64 KB")
    const buffer = await file.read({ buffer: Buffer.alloc(SPEC_LIMIT + 1), length: SPEC_LIMIT + 1, position: 0 })
    if (buffer.bytesRead > SPEC_LIMIT) invalid("spec", "must be at most 64 KB")
    let data: unknown
    try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.buffer.subarray(0, buffer.bytesRead))) }
    catch { invalid("spec", "must contain valid UTF-8 JSON") }
    return validateVideoComposeSpec(data)
  } finally {
    await file.close()
  }
}
