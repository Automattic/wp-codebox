import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { BrowserContext, Page, Video } from "playwright"
import { adoptBrowserVideo, browserRecordVideo, browserVideoElapsed, browserVideoMarker, browserVideoOffset, browserVideoSha256, browserVideoStopper, trimBrowserVideo, type BrowserVideoMarker, type BrowserVideoOffset, type BrowserVideoSize } from "./browser-video.js"

export const BROWSER_SESSION_DEFAULT_VIDEO_MAX_DURATION_MS = 5 * 60_000
export const BROWSER_SESSION_DEFAULT_VIDEO_MAX_BYTES = 50 * 1024 * 1024

export interface BrowserSessionVideoOptions {
  size?: BrowserVideoSize
  maxDurationMs?: number
  maxBytes?: number
}

interface BrowserSessionVideoTimeline extends BrowserVideoSize {
  durationMs: number
  markers: BrowserVideoMarker[]
  truncated: boolean
}

export type BrowserSessionVideoSummary = BrowserSessionVideoTimeline & (
  | { path: string; media_type: "video/webm"; size_bytes: number; sha256: string; error?: never }
  | { error: string; path?: never }
)

// Lives with the context owner, not in the individual CLI calls. Only the
// primary page is evidence; recordVideo also starts on popups, so stop those
// immediately rather than letting them consume the primary page's budget.
export class BrowserSessionVideo {
  private readonly markers: BrowserVideoMarker[] = []
  private readonly origin = performance.now()
  private readonly deadline: number
  private recording?: Video
  private stopRecorder?: () => Promise<void>
  private durationTimer?: ReturnType<typeof setTimeout>
  private sizeTimer?: ReturnType<typeof setInterval>
  private stopping?: Promise<void>
  private stoppedAt?: number
  private truncated = false
  private failure?: string

  private constructor(private readonly staging: string, private readonly size: BrowserVideoSize, private readonly maxDurationMs: number, private readonly maxBytes: number) {
    this.deadline = this.origin + maxDurationMs
  }

  static async create(root: string, size: BrowserVideoSize, options: BrowserSessionVideoOptions): Promise<BrowserSessionVideo> {
    const maxDurationMs = options.maxDurationMs ?? BROWSER_SESSION_DEFAULT_VIDEO_MAX_DURATION_MS
    const maxBytes = options.maxBytes ?? BROWSER_SESSION_DEFAULT_VIDEO_MAX_BYTES
    if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > 2_147_483_647) throw new Error("browser-session video max duration must be a positive timer duration")
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("browser-session video max bytes must be a positive integer")
    await mkdir(root, { recursive: true })
    return new BrowserSessionVideo(await mkdtemp(join(root, ".video-source-")), size, maxDurationMs, maxBytes)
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

  stepEnd(startMs: number | undefined, step: { index: number; kind: string; name?: string; marker?: string }): { videoOffsetMs?: BrowserVideoOffset } {
    if (startMs === undefined) return {}
    const videoOffsetMs = browserVideoOffset(startMs, this.origin, Math.min(this.stoppedAt ?? performance.now(), this.deadline))
    const marker = browserVideoMarker({ ...step, videoOffsetMs })
    if (marker) this.markers.push(marker)
    return { videoOffsetMs }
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
    const timeline = (): BrowserSessionVideoTimeline => ({
      ...this.size,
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
        this.truncated ||= trimmed.sizeLimited
      })
      const sha256 = await browserVideoSha256(staged)
      await mkdir(dirname(output), { recursive: true })
      await rename(staged, output)
      return { ...timeline(), path, media_type: "video/webm", size_bytes, sha256 }
    } catch (error) {
      return { ...timeline(), error: error instanceof Error ? error.message : String(error) }
    } finally {
      await rm(this.staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
