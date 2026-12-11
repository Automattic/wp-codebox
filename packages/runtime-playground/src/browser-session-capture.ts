import { performance } from "node:perf_hooks"
import type { BrowserContext, Page, Request } from "playwright"
import { BrowserArtifactSession } from "./browser-artifact-session.js"
import type { BrowserProbeNetworkRecord } from "./browser-artifacts.js"
import { attachBrowserNetworkRecorder, settleBrowserNetworkTasks } from "./browser-capture-session.js"
import { startBrowserCpuProfiler, writeBrowserCpuProfileArtifacts, type BrowserCpuProfiler } from "./browser-cpu-profile.js"
import { browserProbeWaterfallArtifact } from "./browser-probe-support.js"
import { BROWSER_PROBE_PERFORMANCE_INIT_SCRIPT, browserProbeCheckpoint, browserProbePerformanceArtifact } from "./browser-probe.js"
import { sanitizeBrowserResultValue } from "./browser-result-sanitization.js"

export const BROWSER_SESSION_CAPTURES = ["video", "network", "performance", "cpu-profile"] as const
export type BrowserSessionCaptureKind = Exclude<(typeof BROWSER_SESSION_CAPTURES)[number], "video">
export type BrowserSessionCaptureFiles = Partial<Record<"network" | "waterfall" | "performance" | "cpu_profile" | "cpu_profile_summary", string>>

const CPU_MAX_DURATION_MS = 30 * 60_000
const CPU_SAMPLING_INTERVAL_US = 5_000
const CPU_MAX_BYTES = 16 * 1024 * 1024
const CLOSE_COLLECT_TIMEOUT_MS = 10_000

interface ActCapture {
  accepting: boolean
  requests: WeakSet<Request>
  finished: WeakSet<Request>
  tasks: Set<Promise<void>>
  timing: BrowserSessionTiming
}

interface SlowRequest {
  method: string
  host: string
  path: string
  resource_type: string
  status: number | null
  duration_ms: number
  wait_ms: number
}

export interface BrowserSessionTiming {
  act_duration_ms: number
  request_count: number
  transfer_bytes: number
  slowest_requests: SlowRequest[]
}

export class BrowserSessionCapture {
  private readonly network: BrowserProbeNetworkRecord[] = []
  private readonly networkTasks = new Set<Promise<void>>()
  private act?: ActCapture
  private stopNetwork?: () => Promise<void>
  private cpuProfiler?: BrowserCpuProfiler
  private cpuTimer?: ReturnType<typeof setTimeout>

  constructor(private readonly selected: readonly BrowserSessionCaptureKind[], private readonly artifacts: BrowserArtifactSession) {}

  async start(context: BrowserContext, page: Page, maxLifetimeMs: number): Promise<void> {
    const keepNetwork = this.selected.includes("network")
    if (keepNetwork || this.selected.includes("performance")) {
      this.stopNetwork = attachBrowserNetworkRecorder(context, {
        includePending: keepNetwork,
        shouldRecord: (request) => keepNetwork || (this.act?.accepting === true && this.act.requests.has(request)),
        settle: () => settleBrowserNetworkTasks([...this.networkTasks]),
        onStart: (request) => {
          if (!this.act?.accepting) return
          this.act.requests.add(request)
          this.act.timing.request_count++
        },
        onTask: (request, task) => {
          const act = this.act
          if (act?.accepting && act.requests.has(request)) {
            act.finished.add(request)
            trackTask(act.tasks, task)
          }
          if (keepNetwork) trackTask(this.networkTasks, task)
        },
        record: (record, request) => {
          if (keepNetwork) this.network.push(record)
          const act = this.act
          if (act?.finished.has(request) || (record.type === "requestfailed" && act?.accepting && act.requests.has(request))) {
            addActTiming(act.timing, record)
          }
        },
      })
    }
    if (this.selected.includes("performance")) await page.addInitScript(BROWSER_PROBE_PERFORMANCE_INIT_SCRIPT)
    if (this.selected.includes("cpu-profile")) {
      const profiler = this.cpuProfiler = await startBrowserCpuProfiler(page, CPU_SAMPLING_INTERVAL_US)
      this.cpuTimer = setTimeout(() => void profiler.stop([]).catch(() => undefined), Math.min(maxLifetimeMs, CPU_MAX_DURATION_MS))
      this.cpuTimer.unref?.()
    }
  }

  beginAct(): (() => Promise<BrowserSessionTiming>) | undefined {
    if (!this.stopNetwork) return undefined
    const started = performance.now()
    const act: ActCapture = {
      accepting: true,
      requests: new WeakSet(),
      finished: new WeakSet(),
      tasks: new Set(),
      timing: { act_duration_ms: 0, request_count: 0, transfer_bytes: 0, slowest_requests: [] },
    }
    this.act = act
    return async () => {
      act.accepting = false
      act.timing.act_duration_ms = Math.round(performance.now() - started)
      await settleBrowserNetworkTasks([...act.tasks])
      return act.timing
    }
  }

  endAct(): void {
    this.act = undefined
  }

  async finish(page: Page, startedAt: string, errors: string[]): Promise<BrowserSessionCaptureFiles> {
    const stoppedNetwork = this.stopNetwork?.()
    if (this.cpuTimer) clearTimeout(this.cpuTimer)
    const files: BrowserSessionCaptureFiles = {}
    const collect = async (name: string, write: () => Promise<void>) => {
      try {
        await write()
      } catch (error) {
        errors.push(`${name}: ${sanitizeBrowserResultValue(error instanceof Error ? error.message : String(error), "error")}`)
      }
    }
    await Promise.all([
      collect("cpu-profile", async () => {
        if (!this.cpuProfiler) return
        const captured = await withinCaptureTimeout(this.cpuProfiler.stop([]))
        if (!captured) return
        await writeBrowserCpuProfileArtifacts(this.artifacts, captured, CPU_MAX_BYTES)
        files.cpu_profile = this.artifacts.path("cpu-profile.cpuprofile")
        files.cpu_profile_summary = this.artifacts.path("cpu-profile-summary.json")
      }),
      collect("performance", async () => {
        if (!this.selected.includes("performance")) return
        const checkpoint = await withinCaptureTimeout(browserProbeCheckpoint(page, "final"))
        await this.artifacts.writeJson("performance", "performance.json", browserProbePerformanceArtifact([checkpoint]))
        files.performance = this.artifacts.path("performance.json")
      }),
      collect("network", async () => {
        if (!this.selected.includes("network")) return
        await stoppedNetwork
        const network = this.network
        await this.artifacts.writeJsonLines("network", "network.jsonl", network)
        files.network = this.artifacts.path("network.jsonl")
        await this.artifacts.writeJson("waterfall", "waterfall.json", browserProbeWaterfallArtifact(network, startedAt))
        files.waterfall = this.artifacts.path("waterfall.json")
      }),
    ])
    // Parallel collection should not determine the order of keys in the close result.
    return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
  }
}

function trackTask(tasks: Set<Promise<void>>, task: Promise<void>): void {
  tasks.add(task)
  void task.then(() => tasks.delete(task))
}

function addActTiming(summary: BrowserSessionTiming, record: BrowserProbeNetworkRecord): void {
  summary.transfer_bytes += record.transferSize ?? 0
  let host: string
  let path: string
  try {
    const url = new URL(record.url)
    if (url.protocol !== "https:" && url.protocol !== "http:") return
    host = url.host.slice(0, 255)
    path = url.pathname.slice(0, 500)
  } catch {
    return
  }
  const { startTime = 0, responseEnd = -1, requestStart = -1, responseStart = -1 } = record.timing ?? {}
  const duration_ms = responseEnd >= 0 ? responseEnd : startTime > 0 ? Math.max(0, Date.parse(record.timestamp) - startTime) : 0
  const wait_ms = requestStart >= 0 ? Math.max(0, responseStart - requestStart) : 0
  summary.slowest_requests.push({ method: record.method.slice(0, 32), host, path, resource_type: record.resourceType, status: record.status ?? null, duration_ms, wait_ms })
  summary.slowest_requests.sort((a, b) => b.duration_ms - a.duration_ms)
  if (summary.slowest_requests.length > 5) summary.slowest_requests.pop()
}

async function withinCaptureTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Capture did not finish before its close timeout.")), CLOSE_COLLECT_TIMEOUT_MS) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
