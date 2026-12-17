import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises"
import { dirname, join, posix } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { BrowserContext, Page, Video } from "playwright"
import { adoptBrowserVideo, browserRecordVideo, browserVideoElapsed, browserVideoMarker, browserVideoOffset, browserVideoSha256, browserVideoStopper, transcodeBrowserVideoMp4, trimBrowserVideo, type BrowserVideoMarker, type BrowserVideoOffset, type BrowserVideoSize } from "./browser-video.js"

import type { BrowserPointerPoint } from "./browser-presentation.js"

const MAX_TIMELINE_ENTRIES = 1000
export const BROWSER_SESSION_VIDEO_TIMELINE_SCHEMA = "wp-codebox/browser-session-video-timeline/v1" as const

export const BROWSER_SESSION_DEFAULT_VIDEO_MAX_DURATION_MS = 5 * 60_000
export const BROWSER_SESSION_DEFAULT_VIDEO_MAX_BYTES = 50 * 1024 * 1024

export interface BrowserSessionVideoOptions {
  size?: BrowserVideoSize
  format?: "webm" | "mp4"
  maxDurationMs?: number
  maxBytes?: number
}

type VideoEnvironment = { viewport: BrowserVideoSize; device_scale_factor: number }
type VideoMediaType = "video/webm" | "video/mp4"

interface BrowserSessionVideoDetails extends BrowserVideoSize, VideoEnvironment {
  durationMs: number
  markers: BrowserVideoMarker[]
  truncated: boolean
}

export type BrowserSessionVideoSummary = BrowserSessionVideoDetails & (
  | { path: string; media_type: VideoMediaType; size_bytes: number; sha256: string; error?: never; format_fallback?: { requested: "mp4"; reason: string } }
  | { error: string; path?: never }
)

interface TimelineStep extends BrowserVideoOffset {
  act: number
  index: number
  kind: string
  label?: string
  marker?: string
  status: "passed" | "failed"
  pointer?: BrowserPointerPoint
}

// Lives with the context owner, not in the individual CLI calls. Only the
// primary page is evidence; recordVideo also starts on popups, so stop those
// immediately rather than letting them consume the primary page's budget.
export class BrowserSessionVideo {
  private readonly markers: BrowserVideoMarker[] = []
  private readonly steps: TimelineStep[] = []
  private readonly navigations: Array<{ atMs: number; path: string }> = []
  private origin = performance.now()
  private get deadline(): number { return this.origin + this.maxDurationMs }

  beginRecording(): void { this.origin = performance.now() }
  private recording?: Video
  private stopRecorder?: () => Promise<void>
  private durationTimer?: ReturnType<typeof setTimeout>
  private sizeTimer?: ReturnType<typeof setInterval>
  private stopping?: Promise<void>
  private stoppedAt?: number
  private truncated = false
  private failure?: string

  private constructor(private readonly staging: string, private readonly size: BrowserVideoSize, private readonly environment: VideoEnvironment, private readonly maxDurationMs: number, private readonly maxBytes: number, private readonly format: BrowserSessionVideoOptions["format"]) {}

  static async create(root: string, size: BrowserVideoSize, environment: VideoEnvironment, options: BrowserSessionVideoOptions): Promise<BrowserSessionVideo> {
    if (options.format !== undefined && options.format !== "webm" && options.format !== "mp4") throw new Error("browser-session video format must be webm or mp4")
    const maxDurationMs = options.maxDurationMs ?? BROWSER_SESSION_DEFAULT_VIDEO_MAX_DURATION_MS
    const maxBytes = options.maxBytes ?? BROWSER_SESSION_DEFAULT_VIDEO_MAX_BYTES
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > 2_147_483_647) throw new Error("browser-session video max duration must be a positive timer duration")
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("browser-session video max bytes must be a positive integer")
    await mkdir(root, { recursive: true })
    return new BrowserSessionVideo(await mkdtemp(join(root, ".video-source-")), size, environment, maxDurationMs, maxBytes, options.format)
  }

  contextOptions() {
    return browserRecordVideo(this.staging, this.size)
  }

  async attach(page: Page, context: BrowserContext): Promise<void> {
    this.recording = page.video() ?? undefined
    if (!this.recording) throw new Error("Playwright did not start recording")
    this.stopRecorder = browserVideoStopper(page)
    context.on("page", (popup) => {
      // The new page is still usable; this stops only its video recorder.
      void Promise.resolve().then(() => browserVideoStopper(popup)()).catch(() => undefined)
    })
    const source = await this.recording.path()
    const remaining = this.deadline - performance.now()
    if (remaining <= 0) {
      await this.stop(true)
      return
    }
    this.durationTimer = setTimeout(() => void this.stop(true), Math.ceil(remaining)).unref()
    this.sizeTimer = setInterval(() => {
      void stat(source).then(({ size }) => {
        if (size >= this.maxBytes) return this.stop(true)
      }, () => undefined)
    }, 100).unref()
  }

  stepStart(): number | undefined {
    const now = performance.now()
    return this.stoppedAt === undefined && now < this.deadline ? browserVideoElapsed(this.origin, now) : undefined
  }

  stepEnd(startMs: number | undefined, step: Omit<TimelineStep, keyof BrowserVideoOffset>, legacy?: { index: number; name?: string; marker?: string }): { videoOffsetMs?: BrowserVideoOffset } {
    const end = Math.min(this.stoppedAt ?? performance.now(), this.deadline)
    const offset = browserVideoOffset(startMs ?? browserVideoElapsed(this.origin, end), this.origin, end)
    if (this.steps.length < MAX_TIMELINE_ENTRIES) this.steps.push({ ...step, ...offset })
    if (startMs === undefined || !legacy) return {}
    const marker = browserVideoMarker({ ...legacy, kind: step.kind, videoOffsetMs: offset })
    if (marker && this.markers.length < MAX_TIMELINE_ENTRIES) this.markers.push(marker)
    return { videoOffsetMs: offset }
  }

  navigation(path: string): void {
    const atMs = this.stepStart()
    if (atMs !== undefined && this.navigations.length < MAX_TIMELINE_ENTRIES) this.navigations.push({ atMs, path })
  }

  timeline(summary: Extract<BrowserSessionVideoSummary, { path: string }>) {
    const { path, media_type, width, height, durationMs, truncated, viewport, device_scale_factor } = summary
    const scale = Math.min(device_scale_factor, width / viewport.width, height / viewport.height)
    return {
      schema: BROWSER_SESSION_VIDEO_TIMELINE_SCHEMA,
      video: { path, media_type, width, height, durationMs, truncated },
      viewport,
      device_scale_factor,
      steps: this.steps.map(({ pointer, ...step }) => ({
        ...step,
        startMs: Math.min(step.startMs, durationMs),
        endMs: Math.min(step.endMs, durationMs),
        ...(pointer ? { pointer: { ...pointer, video_x: pointer.x * scale, video_y: pointer.y * scale } } : {}),
      })),
      ...(this.navigations.length ? { navigations: this.navigations.filter(({ atMs }) => atMs <= durationMs) } : {}),
    }
  }

  async finishRecording(): Promise<void> {
    // A take of zero-duration steps can finish before there is a full 25 fps
    // frame to publish. Leave enough time for one frame within the limit.
    if (this.stopRecorder && !this.stopping && this.maxDurationMs >= 40) {
      const remaining = 40 - (performance.now() - this.origin)
      if (remaining > 0) await delay(Math.ceil(remaining))
    }
    await this.stop()
  }

  stop(limitHit = false): Promise<void> {
    if (this.stopping) return this.stopping
    this.stoppedAt = performance.now()
    this.truncated = limitHit || this.stoppedAt >= this.deadline
    clearTimeout(this.durationTimer)
    clearInterval(this.sizeTimer)
    this.stopping = Promise.resolve().then(this.stopRecorder).catch((error: unknown) => {
      this.failure = `could not stop recording: ${error instanceof Error ? error.message : String(error)}`
    })
    return this.stopping
  }

  async finalize(root: string, path: string): Promise<BrowserSessionVideoSummary> {
    const output = join(root, path)
    const staged = join(this.staging, "output.webm")
    let durationMs = Math.min(this.maxDurationMs, browserVideoElapsed(this.origin, this.stoppedAt))
    let frameSize = this.size
    const details = (): BrowserSessionVideoDetails => ({
      ...frameSize,
      ...this.environment,
      durationMs,
      markers: this.markers.filter(({ startMs }) => startMs < durationMs).map((marker) => ({ ...marker, endMs: Math.min(marker.endMs, durationMs) })),
      truncated: this.truncated,
    })
    try {
      if (this.failure) throw new Error(this.failure)
      if (!this.recording) throw new Error("Playwright did not start recording")
      const size_bytes = await adoptBrowserVideo(this.recording, staged, (write) => write(staged), "browser-session", async (source, size, destination) => {
        if (size >= this.maxBytes) this.truncated = true
        // The encoder can flush additional bytes on stop and pads the final
        // frame. Remux to enforce the published artifact's limits.
        const trimmed = await trimBrowserVideo(source, destination, durationMs, this.maxBytes)
        durationMs = trimmed.durationMs
        frameSize = trimmed.size
        this.truncated ||= trimmed.sizeLimited
      })
      const sha256 = await browserVideoSha256(staged)
      await mkdir(dirname(output), { recursive: true })
      await rename(staged, output)
      const webm = { ...details(), path, media_type: "video/webm" as const, size_bytes, sha256 }
      if (this.format !== "mp4") return webm
      try {
        const mp4 = join(this.staging, "output.mp4")
        const mp4Path = posix.join(posix.dirname(path), "video.mp4")
        const bytes = await transcodeBrowserVideoMp4(output, mp4, this.maxBytes, durationMs)
        const hash = await browserVideoSha256(mp4)
        await rename(mp4, join(root, mp4Path))
        await rm(output, { force: true }).catch(() => undefined)
        return { ...webm, path: mp4Path, media_type: "video/mp4", width: Math.ceil(webm.width / 2) * 2, height: Math.ceil(webm.height / 2) * 2, size_bytes: bytes, sha256: hash }
      } catch (error) {
        // Avoid leaking command lines and absolute staging paths into evidence.
        const reason = error instanceof Error && !error.message.startsWith("Command failed:") ? error.message : "ffmpeg could not transcode the recording"
        return { ...webm, format_fallback: { requested: "mp4", reason } }
      }
    } catch (error) {
      return { ...details(), error: error instanceof Error ? error.message : String(error) }
    } finally {
      await rm(this.staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
