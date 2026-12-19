import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile, realpath } from "node:fs/promises"
import { join, resolve, extname } from "node:path"
import { silentH264Args } from "@automattic/wp-codebox-core/internals"
import { browserFfmpegPath, browserVideoSha256 } from "./browser-video.js"
import { cardFilter, joinFilter, sceneFilter, seconds } from "./video-compose-motion.js"
import { composeMusicCues, composePlan, readComposeSource } from "./video-compose-plan.js"
import { renderComposeMusic, writeMusicWav } from "./video-compose-music.js"
import { readComposeLogo } from "./video-compose-logo.js"
import { withComposePlates } from "./video-compose-plates.js"
import { readVideoComposeSpec, VideoComposeError } from "./video-compose-spec.js"
import { runFfmpeg, writeMarkerFrame } from "./video-edit.js"

export { VideoComposeError } from "./video-compose-spec.js"

/** `logo` is a PNG or SVG brand logo for motion cards (`kinetic`, `prompt`, `end`). */
export type VideoComposeOptions = { spec: string; out: string; logo?: string } & (
  | { artifacts: string; video?: never; timeline?: never }
  | { artifacts?: never; video: string; timeline: string }
)

async function recordingPaths(options: VideoComposeOptions) {
  if (options.artifacts === undefined) return { video: resolve(options.video), timeline: resolve(options.timeline) }
  for (const dir of [resolve(options.artifacts), resolve(options.artifacts, "browser-session")]) {
    const timeline = join(dir, "video-timeline.json")
    if (!await isFile(timeline)) continue
    for (const name of ["video.mp4", "video.webm"]) {
      const video = join(dir, name)
      if (await isFile(video)) return { timeline, video }
    }
  }
  throw new VideoComposeError("invalid-input", "--artifacts must contain video-timeline.json and video.mp4 or video.webm, together in the directory or its browser-session subdirectory.")
}

async function isFile(path: string) {
  return stat(path).then((info) => info.isFile(), () => false)
}

export async function composeVideo(options: VideoComposeOptions) {
  const spec = await readVideoComposeSpec(options.spec)
  const { video, timeline } = await recordingPaths(options)
  const format = { ".webm": "matroska", ".mp4": "mov" }[extname(video).toLowerCase()]
  if (!format || !await isFile(video)) throw new VideoComposeError("invalid-input", "Recording must be a local .mp4 or .webm file.")
  const data: unknown = await readFile(timeline, "utf8").then(JSON.parse).catch((cause: unknown) => {
    throw new VideoComposeError("invalid-input", "Could not read the recording timeline as JSON.", { cause })
  })
  const source = readComposeSource(data)
  const plan = composePlan(spec, source)
  const logo = options.logo === undefined ? undefined : await readComposeLogo(options.logo)
  const binary = await browserFfmpegPath("video compose", { libx264: true }).catch((cause: unknown) => {
    throw new VideoComposeError("ffmpeg-unavailable", "Video compose requires ffmpeg with libx264. Install it on PATH or set FFMPEG_PATH.", { cause })
  })
  const out = resolve(options.out)
  const names = ["composed.mp4", "composed-timeline.json", "storyboard.png"]
  let staging: string | undefined
  try {
    await mkdir(out, { recursive: true })
    const parent = await realpath(out)
    const destinations = names.map((name) => join(parent, name))
    for (const path of [video, timeline, options.spec]) {
      if (destinations.includes(await realpath(path))) throw new VideoComposeError("invalid-input", "Compose outputs must not overwrite a recording, timeline, or edit spec input.")
    }
    const work = await mkdtemp(join(out, ".video-compose-"))
    staging = work
    const { fps, width, height } = plan
    const encode = (args: string[], output: string, frames: number, crf?: number) => runFfmpeg([
      "-nostdin", "-y", "-v", "error", "-filter_complex_threads", "2", ...args,
      "-map", "[v]", "-map_metadata", "-1", "-map_chapters", "-1", "-frames:v", String(frames), "-pix_fmt", "yuv420p", "-threads", "4", ...silentH264Args(crf), output,
    ], "composing video", binary)
    // A card is a still plate the filter animates, or with a motion template a numbered frame sequence.
    const plates: { frames: string[]; captions: (string | undefined)[]; intro?: { path: string; sequence: boolean }; outro?: { path: string; sequence: boolean } } = { frames: [], captions: [] }
    await withComposePlates(spec, plan, async (plate, motion) => {
      for (const [index, address] of plan.addresses.entries()) {
        plates.frames[index] = join(work, `frame-${index}.png`)
        await plate({ kind: "frame", address }, plates.frames[index]!)
      }
      for (const [index, scene] of plan.scenes.entries()) {
        if (!scene.caption) continue
        plates.captions[index] = join(work, `caption-${index}.png`)
        await plate({ kind: "caption", text: scene.caption }, plates.captions[index]!)
      }
      for (const kind of ["intro", "outro"] as const) {
        const card = spec[kind]
        if (!card) continue
        if (card.template === "title") {
          plates[kind] = { path: join(work, `${kind}.png`), sequence: false }
          await plate({ kind: "card", title: card.title, subtitle: card.subtitle }, plates[kind].path)
          continue
        }
        const prefix = join(work, `${kind}-`)
        const frames = kind === "intro" ? plan.introFrames : plan.outroFrames
        await motion({ template: card.template, title: card.title, subtitle: card.subtitle, frames, exit: kind === "intro" }, prefix)
        // image2 reads % as a pattern character, so a % in the output directory is escaped as %%.
        plates[kind] = { path: `${prefix.replaceAll("%", "%%")}%05d.png`, sequence: true }
      }
    }, logo)

    const clips: string[] = []
    const path = join(out, "composed.mp4")
    const movie = join(work, "composed.mp4")
    const renderClip = async (args: string[], filter: string, frames: number) => {
      // A single clip gets the final encode directly; otherwise keep joins near-lossless.
      const clip = plan.scenes.length === 1 && !plan.introFrames && !plan.outroFrames ? movie : join(work, `clip-${clips.length}.mp4`)
      await encode([...args, "-filter_complex", filter], clip, frames, clip === movie ? 18 : 12)
      clips.push(clip)
    }
    const renderCard = (card: { path: string; sequence: boolean }, frames: number) => card.sequence
      // The motion frames are already the finished card; only the file pattern this code built reaches ffmpeg.
      ? renderClip(["-protocol_whitelist", "file", "-f", "image2", "-pattern_type", "sequence", "-framerate", String(fps), "-start_number", "0", "-i", card.path], "[0:v]format=yuv420p[v]", frames)
      : renderClip([
        "-f", "lavfi", "-i", `color=c=0x${spec.theme.background.slice(1)}:s=${width}x${height}:r=${fps}`,
        "-loop", "1", "-framerate", String(fps), "-i", card.path,
      ], cardFilter(plan), frames)
    if (plates.intro) await renderCard(plates.intro, plan.introFrames)
    for (const [index, scene] of plan.scenes.entries()) {
      const caption = plates.captions[index]
      const seek = Math.max(0, scene.from - 250)
      await renderClip([
        "-protocol_whitelist", "file", "-threads", "2", "-f", format, "-ss", seconds(seek), "-i", video,
        ...scene.chrome.flatMap(({ address }) => ["-i", plates.frames[address]!]),
        ...(caption ? ["-loop", "1", "-framerate", String(fps), "-i", caption] : []),
      ], sceneFilter(plan, scene, Boolean(caption), spec.transitions === "smooth", seek), scene.frames)
    }
    if (plates.outro) await renderCard(plates.outro, plan.outroFrames)
    if (clips.length > 1) await encode([...clips.flatMap((clip) => ["-threads", "1", "-i", clip]), "-filter_complex", joinFilter(plan)], movie, plan.totalFrames)

    let music: { mood: string; key: string; mode: string; bpm: number } | undefined
    if (spec.music) {
      const score = renderComposeMusic(spec.music, composeMusicCues(plan, source))
      const wav = join(work, "music.wav")
      await writeMusicWav(wav, score.pcm)
      const silent = join(work, "silent.mp4")
      await rename(movie, silent)
      // Fixed arguments only: the score is synthesized from validated choices, so nothing from the spec reaches ffmpeg.
      await runFfmpeg([
        "-nostdin", "-y", "-v", "error", "-protocol_whitelist", "file", "-i", silent, "-f", "wav", "-i", wav,
        "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "-1", "-c:v", "copy",
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", movie,
      ], "adding the score", binary)
      music = { mood: spec.music.mood, key: spec.music.key, mode: spec.music.mode, bpm: Math.round(score.bpm * 10) / 10 }
    }
    const composedTimeline = music ? { ...plan.timeline, music } : plan.timeline
    const sheet = [...composedTimeline.scenes, ...composedTimeline.cards].sort((a, b) => a.output.start_ms - b.output.start_ms)
    const thumbs = []
    for (const [index, { output }] of sheet.entries()) {
      const still = join(work, `still-${index}.png`)
      // Seek just before the chosen frame so millisecond rounding cannot skip it.
      const sample = Math.max(0, (output.start_ms + output.end_ms) / 2 - 500 / fps - 1)
      await writeMarkerFrame(movie, still, sample, { binary, width: 240 })
      thumbs.push(still)
    }
    // Loaded on use, like playwright in video-compose-plates.ts, so importing the package root stays cheap.
    const { default: sharp } = await import("sharp")
    const { width: thumbWidth = 240, height: thumbHeight = 0 } = await sharp(thumbs[0]).metadata()
    const columns = Math.min(5, thumbs.length)
    const gutter = 10
    const rows = Math.ceil(thumbs.length / columns)
    await sharp({ create: { width: columns * (thumbWidth + gutter) + gutter, height: rows * (thumbHeight + gutter) + gutter, channels: 3, background: "#16171d" } })
      .composite(thumbs.map((input, i) => ({ input, left: gutter + i % columns * (thumbWidth + gutter), top: gutter + Math.floor(i / columns) * (thumbHeight + gutter) })))
      .png().toFile(join(work, "storyboard.png"))
    await writeFile(join(work, "composed-timeline.json"), `${JSON.stringify(composedTimeline, null, 2)}\n`)
    const size_bytes = (await stat(movie)).size
    const sha256 = await browserVideoSha256(movie)
    for (const name of names) await rename(join(work, name), join(out, name))
    return { path, size_bytes, sha256, width, height, duration_ms: composedTimeline.duration_ms, scenes: plan.scenes.length, ...(music && { music }), warnings: plan.warnings }
  } catch (cause) {
    if (cause instanceof VideoComposeError) throw cause
    throw new VideoComposeError("compose-failed", `Video compose failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}
