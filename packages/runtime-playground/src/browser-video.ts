import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, createReadStream } from "node:fs"
import { access, copyFile, readdir, stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import type { BrowserContextOptions, Page, Video } from "playwright"

export interface BrowserVideoSize { width: number; height: number }
export interface BrowserVideoOffset { startMs: number; endMs: number }
export interface BrowserVideoMarker extends BrowserVideoOffset { index: number; kind: string; name?: string }

const BROWSER_VIDEO_MAX_PIXELS = 8_294_400

export function parseBrowserVideoSize(raw: string | undefined, command: string): BrowserVideoSize | undefined {
  if (!raw?.trim()) return undefined
  const match = /^(\d+)x(\d+)$/i.exec(raw.trim())
  if (!match) throw new Error(`${command} video-size must be <width>x<height>`)
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw new Error(`${command} video-size dimensions must be positive integers`)
  return browserVideoSize({ width, height }, undefined)
}

export function browserVideoSize(explicit: BrowserVideoSize | undefined, viewport: BrowserVideoSize | undefined): BrowserVideoSize | undefined {
  const size = explicit ?? viewport
  if (!size) return undefined
  const factor = Math.min(1, Math.sqrt(BROWSER_VIDEO_MAX_PIXELS / (size.width * size.height)))
  return { width: Math.max(1, Math.floor(size.width * factor)), height: Math.max(1, Math.floor(size.height * factor)) }
}

export function browserRecordVideo(dir: string, size: BrowserVideoSize | undefined): Pick<BrowserContextOptions, "recordVideo"> {
  return { recordVideo: { dir, ...(size ? { size } : {}) } }
}

export function browserVideoElapsed(origin: number, now = performance.now()): number {
  return Math.max(0, Math.round(now - origin))
}

export function browserVideoOffset(startMs: number, origin: number, end = performance.now()): BrowserVideoOffset {
  return { startMs, endMs: Math.max(startMs, browserVideoElapsed(origin, end)) }
}

export function browserVideoMarker(record: { index: number; kind: string; name?: string; marker?: string; videoOffsetMs?: BrowserVideoOffset }): BrowserVideoMarker | undefined {
  if (!record.videoOffsetMs) return undefined
  const name = record.kind === "screenshot" ? record.name ?? record.marker : record.marker
  if (!(record.kind === "screenshot" && typeof record.name === "string" && record.name.length > 0) && !record.marker) return undefined
  return { index: record.index, kind: record.kind, ...(name ? { name } : {}), ...record.videoOffsetMs }
}

export async function nonEmptyBrowserVideo(path: string, label: string): Promise<number> {
  const file = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
  if (!file?.isFile() || !file.size) throw new Error(`${label} an empty recording`)
  return file.size
}

// Call after the recorder has stopped. Local Playwright names the raw video;
// adopting by path also works after the Playwright connection has closed.
export async function adoptBrowserVideo(recording: Video, destination: string, adopt: (write: (path: string) => Promise<void>) => Promise<unknown>, command: string, prepare?: (source: string, size: number, destination: string) => Promise<void>): Promise<number> {
  const source = await recording.path()
  const size = await nonEmptyBrowserVideo(source, `${command} capture=video produced`)
  await adopt((path) => prepare ? prepare(source, size, path) : copyFile(source, path))
  return await nonEmptyBrowserVideo(destination, `${command} capture=video adopted`)
}

// Playwright's public Video API can only finalize automatic recordVideo by
// closing the page/context. In local Playwright the automatic recorder is
// the first screencast client. Its shutdown callback detaches that client
// and flushes its encoder without disturbing the page or other clients.
// Keep this Playwright 1.65 implementation detail isolated and fail at open
// if the hook is unavailable rather than recording with no way to stop.
interface LocalRecordingClient { gracefulClose?: () => Promise<void> }
export function browserVideoStopper(page: Page): () => Promise<void> {
  const local = page as Page & { _connection?: { toImpl?: (page: Page) => { screencast?: { _clients?: Map<LocalRecordingClient, unknown> } } } }
  const recorder = local._connection?.toImpl?.(page)?.screencast?._clients?.keys().next().value
  if (typeof recorder?.gracefulClose !== "function") throw new Error("Bounded browser video requires a local Playwright recorder that can be stopped")
  const stop = recorder.gracefulClose.bind(recorder)
  return stop
}

export async function browserVideoSha256(path: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest("hex")
}

export async function browserFfmpegPath(purpose: string): Promise<string> {
  const candidates = [process.env.FFMPEG_PATH].filter((candidate): candidate is string => Boolean(candidate))
  const cacheRoot = process.platform === "darwin" ? join(homedir(), "Library", "Caches")
    : process.platform === "win32" ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
    : process.env.XDG_CACHE_HOME || join(homedir(), ".cache")
  const configured = process.env.PLAYWRIGHT_BROWSERS_PATH
  const browsersPath = configured === "0" ? join(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), ".local-browsers")
    : configured ? resolve(process.env.INIT_CWD ?? process.cwd(), configured) : join(cacheRoot, "ms-playwright")
  const binary = process.platform === "linux" ? "ffmpeg-linux" : process.platform === "darwin" ? "ffmpeg-mac" : "ffmpeg-win64.exe"
  for (const entry of (await readdir(browsersPath).catch(() => [] as string[])).sort().reverse()) {
    if (entry.startsWith("ffmpeg-")) candidates.push(join(browsersPath, entry, binary))
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.push(join(directory, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"))
  }
  for (const candidate of candidates) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate
  }
  throw new Error(`${purpose} requires ffmpeg: install Playwright's ffmpeg (npx playwright install ffmpeg), put ffmpeg on PATH, or set FFMPEG_PATH`)
}

// Playwright pads the final frame and FFmpeg buffers writes, so polling alone
// cannot guarantee a hard limit. Remux a playable prefix (never slice bytes).
export async function trimBrowserVideo(source: string, output: string, maxDurationMs: number, maxBytes: number): Promise<{ durationMs: number; sizeLimited: boolean }> {
  const ffmpeg = await browserFfmpegPath("browser-session video trimming")
  // The automatic Playwright recorder uses 25 fps. Avoid including a final
  // frame whose display interval would extend past the requested limit.
  const frameMs = 40
  const durationLimit = Math.floor(maxDurationMs / frameMs) * frameMs
  const run = promisify(execFile)
  let sizeLimited = false
  for (let duration = durationLimit; duration >= frameMs; duration = Math.floor(duration / (2 * frameMs)) * frameMs) {
    await run(ffmpeg, ["-v", "error", "-nostdin", "-y", "-i", source, "-t", String(duration / 1000), "-c", "copy", output], { timeout: 30_000 })
    if (await nonEmptyBrowserVideo(output, "browser-session video trimming produced") > maxBytes) {
      sizeLimited = true
      continue
    }
    // Use the muxed duration: FFmpeg progress includes encoder lookahead.
    // The Playwright bundle has no ffprobe; `ffmpeg -i` prints metadata and
    // exits 1 because there is no output argument.
    const metadata = await run(ffmpeg, ["-hide_banner", "-i", output], { timeout: 30_000 }).then(
      ({ stderr }) => stderr,
      (error: { code?: number; stderr?: string }) => { if (error.code !== 1) throw error; return error.stderr ?? "" },
    )
    const time = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(metadata)
    const durationMs = time ? Math.round((Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])) * 1000) : 0
    if (durationMs > 0 && durationMs <= maxDurationMs) return { durationMs, sizeLimited }
  }
  throw new Error("browser-session video limits are too small for a non-empty recording")
}
