import { performance } from "node:perf_hooks"
import type { BrowserContext, Page, Request } from "playwright"
import { BrowserArtifactSession } from "./browser-artifact-session.js"
import type { BrowserProbeNetworkRecord } from "./browser-artifacts.js"
import { BrowserFailedResponseBodies } from "./browser-failed-response-bodies.js"
import { attachBrowserNetworkRecorder, settleBrowserNetworkTasks } from "./browser-capture-session.js"
import { BrowserNetworkBodyCapture, browserNetworkRecordFailed, type BrowserNetworkBodyCaptureOptions } from "./browser-network-capture.js"
import { startBrowserCpuProfiler, writeBrowserCpuProfileArtifacts, type BrowserCpuProfiler } from "./browser-cpu-profile.js"
import { redactBrowserNetworkUrl } from "./browser-metrics.js"
import { browserProbeWaterfallArtifact } from "./browser-probe-support.js"
import { BROWSER_PROBE_PERFORMANCE_INIT_SCRIPT, browserProbeCheckpoint, browserProbePerformanceArtifact } from "./browser-probe.js"
import { sanitizeBrowserResultValue } from "./browser-result-sanitization.js"
import { BrowserSessionInitiatorRecorder, type InitiatorMatch } from "./browser-session-initiator-recorder.js"
import { BrowserSessionPhpProfile, type PhpProfileSummary } from "./browser-session-php-profile.js"
import { WORDPRESS_PHP_PROFILE_ID_HEADER } from "./wordpress-php-profiler-plugin.js"
import { duplicateRequests, initiatorCallerChain, initiatorLabel, requestInitiatorEndpoints, type DuplicateRequest, type RequestEndpoint, type RequestInitiatorSample } from "./browser-session-initiator-summary.js"

export const BROWSER_SESSION_CAPTURES = ["video", "network", "performance", "cpu-profile", "initiators", "php-profile"] as const
export type BrowserSessionCaptureKind = Exclude<(typeof BROWSER_SESSION_CAPTURES)[number], "video">
export type BrowserSessionCaptureFiles = Partial<Record<"network" | "waterfall" | "performance" | "cpu_profile" | "cpu_profile_summary" | "request_initiators" | "php_profile", string>>

const CPU_MAX_DURATION_MS = 30 * 60_000
const CPU_SAMPLING_INTERVAL_US = 5_000
const CPU_MAX_BYTES = 16 * 1024 * 1024
const CLOSE_COLLECT_TIMEOUT_MS = 10_000
const NETWORK_LOG_DEFAULT_LIMIT = 200
const NETWORK_LOG_MAX_LIMIT = 1000

export const BROWSER_SESSION_NETWORK_LOG_SCHEMA = "wp-codebox/browser-session-network/v1" as const

export interface BrowserSessionNetworkQuery {
  /** Return records with `seq` greater than this cursor. Defaults to 0 (from the start). */
  since?: number
  /** Keep records whose redacted URL contains this text. */
  urlContains?: string
  /** Keep request failures, HTTP status >= 400, and `http_envelope` status >= 400. */
  failedOnly?: boolean
  /** Maximum records returned. Defaults to 200, at most 1000. */
  limit?: number
}

export interface BrowserSessionNetworkLog {
  schema: typeof BROWSER_SESSION_NETWORK_LOG_SCHEMA
  session_id: string
  status: "open" | "closed"
  since: number
  /** Pass as `since` to continue: the last returned `seq`, or the cursor scanned to when nothing matched. */
  next_seq: number
  /** Highest `seq` recorded so far. */
  latest_seq: number
  /** True when more matching records remain after `next_seq`. */
  truncated: boolean
  records: BrowserProbeNetworkRecord[]
}

interface ActCapture {
  accepting: boolean
  requests: WeakSet<Request>
  finished: WeakSet<Request>
  tasks: Set<Promise<void>>
  timing: BrowserSessionTiming
  initiators: StartedInitiator[]
  slowestMatches: Map<SlowRequest, StartedInitiator>
  phpProfileIds: WeakMap<SlowRequest, string>
}

interface StartedInitiator {
  match: InitiatorMatch
  sample: RequestInitiatorSample
}

interface RecordedInitiator extends StartedInitiator {
  record: BrowserProbeNetworkRecord
}

interface SlowRequest {
  method: string
  host: string
  path: string
  resource_type: string
  status: number | null
  duration_ms: number
  wait_ms: number
  initiator?: string
  caller_chain?: string
  /** What the server spent the request on. Requires the `php-profile` capture. */
  php?: PhpProfileSummary
}

export interface BrowserSessionTiming {
  act_duration_ms: number
  request_count: number
  transfer_bytes: number
  slowest_requests: SlowRequest[]
  duplicate_requests?: DuplicateRequest[]
}

export type BrowserSessionNetworkLogPage = Omit<BrowserSessionNetworkLog, "schema" | "session_id" | "status">

/** Filters `seq`-numbered network records after a cursor. Shared by the live log and the closed-session artifact read. */
export function browserSessionNetworkLogPage(network: readonly BrowserProbeNetworkRecord[], query: BrowserSessionNetworkQuery = {}): BrowserSessionNetworkLogPage {
  const since = Number.isSafeInteger(query.since) && (query.since ?? 0) > 0 ? query.since! : 0
  const limit = Math.min(NETWORK_LOG_MAX_LIMIT, Number.isSafeInteger(query.limit) && (query.limit ?? 0) > 0 ? query.limit! : NETWORK_LOG_DEFAULT_LIMIT)
  const records: BrowserProbeNetworkRecord[] = []
  let latest = 0
  let scanned = since
  let truncated = false
  for (const record of network) {
    const seq = record.seq ?? 0
    latest = Math.max(latest, seq)
    if (seq <= since || truncated) continue
    const matches = (!query.urlContains || record.url.includes(query.urlContains)) && (!query.failedOnly || browserNetworkRecordFailed(record))
    if (matches && records.length >= limit) {
      truncated = true
      continue
    }
    scanned = seq
    if (matches) records.push(record)
  }
  return { since, next_seq: scanned, latest_seq: latest, truncated, records }
}

export class BrowserSessionCapture {
  private readonly network: BrowserProbeNetworkRecord[] = []
  private networkSeq = 0
  private readonly bodyCapture?: BrowserNetworkBodyCapture
  private readonly networkTasks = new Set<Promise<void>>()
  private initiatorRecorder?: BrowserSessionInitiatorRecorder
  private readonly startedInitiators = new WeakMap<Request, StartedInitiator>()
  private readonly recordedInitiators: RecordedInitiator[] = []
  private act?: ActCapture
  private stopNetwork?: () => Promise<void>
  private cpuProfiler?: BrowserCpuProfiler
  private cpuTimer?: ReturnType<typeof setTimeout>
  private phpProfile?: BrowserSessionPhpProfile

  /** `blockedPattern` names the request block pattern that aborted a request, so its network entry can say so. */
  constructor(
    private readonly selected: readonly BrowserSessionCaptureKind[],
    private readonly artifacts: BrowserArtifactSession,
    private readonly initiatorIgnore: readonly string[] = [],
    bodies?: BrowserNetworkBodyCaptureOptions,
    private readonly blockedPattern?: (request: Request) => string | undefined,
    private readonly phpProfileDirectories: readonly string[] = [],
  ) {
    const bodyCapture = bodies ? new BrowserNetworkBodyCapture(bodies) : undefined
    if (bodyCapture?.enabled) {
      if (!selected.includes("network")) throw new Error("browser-session response body capture requires the network capture")
      this.bodyCapture = bodyCapture
    }
  }

  get capturesNetwork(): boolean {
    return this.selected.includes("network")
  }

  /** Network records captured so far, after a `seq` cursor, without waiting for close. */
  networkLog(query: BrowserSessionNetworkQuery = {}): BrowserSessionNetworkLogPage {
    return browserSessionNetworkLogPage(this.network, query)
  }

  async start(context: BrowserContext, page: Page, maxLifetimeMs: number): Promise<void> {
    const keepNetwork = this.selected.includes("network")
    if (this.selected.includes("initiators")) this.initiatorRecorder = new BrowserSessionInitiatorRecorder(context)
    const failedBodies = this.bodyCapture?.capturesFailed ? new BrowserFailedResponseBodies(context) : undefined
    await failedBodies?.start(page)
    if (keepNetwork || this.initiatorRecorder || this.selected.includes("performance") || this.selected.includes("php-profile")) {
      this.stopNetwork = attachBrowserNetworkRecorder(context, {
        includePending: keepNetwork,
        shouldRecord: (request) => keepNetwork || this.startedInitiators.has(request) || (this.act?.accepting === true && this.act.requests.has(request)),
        admitPending: !keepNetwork && this.initiatorRecorder ? (request) => this.startedInitiators.has(request) : undefined,
        settle: () => settleBrowserNetworkTasks([...this.networkTasks]),
        ...(this.bodyCapture ? { bodyCapture: this.bodyCapture } : {}),
        ...(failedBodies ? { heldBody: (response) => failedBodies.take(response) } : {}),
        onStart: (request) => {
          const match = this.initiatorRecorder?.request(request)
          if (match) {
            const endpoint = requestEndpoint(request.method(), redactBrowserNetworkUrl(request.url().split(/[?#]/, 1)[0]))
            if (endpoint) {
              const started = { match, sample: { ...endpoint, duration_ms: 0 } }
              this.startedInitiators.set(request, started)
              if (this.act?.accepting) this.act.initiators.push(started)
            }
          }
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
          if (keepNetwork || this.startedInitiators.has(request)) trackTask(this.networkTasks, task)
        },
        record: (record, request) => {
          if (keepNetwork) {
            // Number the record in place: initiator stacks are attached to this same object at close.
            const blocked = this.blockedPattern?.(request)
            if (blocked) Object.assign(record, withBlockedPattern(record, blocked))
            record.seq = ++this.networkSeq
            this.network.push(record)
          }
          const act = this.act
          const started = this.startedInitiators.get(request)
          const inAct = act?.finished.has(request) || (record.type === "requestfailed" && act?.accepting && act.requests.has(request))
          if (!started && !inAct) return
          const timing = requestTiming(record, started?.sample)
          if (started && timing) {
            // The act counts starts, but only includes durations for completions in its window.
            if (inAct) started.sample.duration_ms = timing.duration_ms
            this.recordedInitiators.push({ record, match: started.match, sample: { ...started.sample, duration_ms: timing.duration_ms } })
          }
          if (act && inAct) {
            act.timing.transfer_bytes += record.transferSize ?? 0
            if (timing) {
              const phpProfileId = record.responseHeaders?.[WORDPRESS_PHP_PROFILE_ID_HEADER]
              if (phpProfileId) act.phpProfileIds.set(timing, phpProfileId)
              addSlowRequest(act, timing, started)
            }
          }
        },
      })
    }
    if (this.initiatorRecorder) await this.initiatorRecorder.start()
    if (this.selected.includes("performance")) await page.addInitScript(BROWSER_PROBE_PERFORMANCE_INIT_SCRIPT)
    if (this.selected.includes("php-profile")) {
      this.phpProfile = new BrowserSessionPhpProfile(this.phpProfileDirectories, maxLifetimeMs)
      await this.phpProfile.start()
    }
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
      initiators: [],
      slowestMatches: new Map(),
      phpProfileIds: new WeakMap(),
      timing: { act_duration_ms: 0, request_count: 0, transfer_bytes: 0, slowest_requests: [] },
    }
    this.act = act
    return async () => {
      act.accepting = false
      act.timing.act_duration_ms = Math.round(performance.now() - started)
      await settleBrowserNetworkTasks([...act.tasks])
      if (this.initiatorRecorder) {
        await collectStacks(act.initiators)
        for (const slow of act.timing.slowest_requests) {
          const frames = act.slowestMatches.get(slow)?.sample.frames
          const label = initiatorLabel(frames, this.initiatorIgnore)
          if (label !== undefined) slow.initiator = label
          slow.caller_chain = initiatorCallerChain(frames)
        }
        act.timing.duplicate_requests = duplicateRequests(act.initiators.map(({ sample }) => sample), this.initiatorIgnore)
      }
      const phpProfile = this.phpProfile
      if (phpProfile) {
        await Promise.all(act.timing.slowest_requests.map(async (slow) => {
          const php = await phpProfile.summary(act.phpProfileIds.get(slow))
          if (php) slow.php = php
        }))
      }
      return act.timing
    }
  }

  endAct(): void {
    this.act = undefined
  }

  /** Adds an `apiRequest` step's response to the network log; API requests bypass the browser recorder. */
  recordApiRequest(record: BrowserProbeNetworkRecord): void {
    if (this.selected.includes("network")) this.network.push(record)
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
    const collectedInitiators = this.initiatorRecorder && withinCaptureTimeout((async () => {
      await stoppedNetwork
      await collectStacks(this.recordedInitiators)
    })()).catch(() => undefined).finally(() => this.initiatorRecorder?.stop())
    await Promise.all([
      collect("initiators", async () => {
        if (!collectedInitiators) return
        await collectedInitiators
        const endpoints = requestInitiatorEndpoints(this.recordedInitiators.map(({ sample }) => sample), this.initiatorIgnore)
        await this.artifacts.writeJson("requestInitiators", "request-initiators.json", { endpoints })
        files.request_initiators = this.artifacts.path("request-initiators.json")
      }),
      collect("cpu-profile", async () => {
        if (!this.cpuProfiler) return
        const captured = await withinCaptureTimeout(this.cpuProfiler.stop([]))
        if (!captured) return
        await writeBrowserCpuProfileArtifacts(this.artifacts, captured, CPU_MAX_BYTES)
        files.cpu_profile = this.artifacts.path("cpu-profile.cpuprofile")
        files.cpu_profile_summary = this.artifacts.path("cpu-profile-summary.json")
      }),
      collect("php-profile", async () => {
        if (!this.phpProfile) return
        await this.artifacts.writeJson("phpProfile", "php-profile.json", await this.phpProfile.finish(errors))
        files.php_profile = this.artifacts.path("php-profile.json")
      }),
      collect("performance", async () => {
        if (!this.selected.includes("performance")) return
        const checkpoint = await withinCaptureTimeout(browserProbeCheckpoint(page, "final"))
        await this.artifacts.writeJson("performance", "performance.json", browserProbePerformanceArtifact([checkpoint]))
        files.performance = this.artifacts.path("performance.json")
      }),
      collect("network", async () => {
        if (!this.selected.includes("network")) return
        await (collectedInitiators ?? stoppedNetwork)
        const network = this.network
        if (this.initiatorRecorder) {
          for (const { record, sample } of this.recordedInitiators) {
            if (sample.frames) Object.assign(record, { initiator: sample.frames })
          }
        }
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

function withBlockedPattern(record: BrowserProbeNetworkRecord, pattern: string | undefined): BrowserProbeNetworkRecord {
  return pattern === undefined ? record : { ...record, blocked: true, blockedPattern: pattern }
}

function trackTask(tasks: Set<Promise<void>>, task: Promise<void>): void {
  tasks.add(task)
  void task.then(() => tasks.delete(task))
}

async function collectStacks(entries: readonly StartedInitiator[]): Promise<void> {
  const tasks: Promise<void>[] = []
  for (const { match, sample } of entries) {
    if (match.stack && !sample.frames) tasks.push(match.stack.then((frames) => { sample.frames = frames }))
  }
  await settleBrowserNetworkTasks(tasks)
}

function requestEndpoint(method: string, rawUrl: string): RequestEndpoint | undefined {
  try {
    const url = new URL(rawUrl)
    if (url.protocol !== "https:" && url.protocol !== "http:") return
    return { method: method.slice(0, 32), host: url.host.slice(0, 255), path: url.pathname.slice(0, 500) }
  } catch {
    return
  }
}

function requestTiming(record: BrowserProbeNetworkRecord, endpoint = requestEndpoint(record.method, record.url)): SlowRequest | undefined {
  if (!endpoint) return
  const { startTime = 0, responseEnd = -1, requestStart = -1, responseStart = -1 } = record.timing ?? {}
  const duration_ms = responseEnd >= 0 ? responseEnd : startTime > 0 ? Math.max(0, Date.parse(record.timestamp) - startTime) : 0
  const wait_ms = requestStart >= 0 ? Math.max(0, responseStart - requestStart) : 0
  return { method: endpoint.method, host: endpoint.host, path: endpoint.path, resource_type: record.resourceType, status: record.status ?? null, duration_ms, wait_ms }
}

function addSlowRequest(act: ActCapture, timing: SlowRequest, captured?: StartedInitiator): void {
  const slowest = act.timing.slowest_requests
  slowest.push(timing)
  if (captured) act.slowestMatches.set(timing, captured)
  slowest.sort((a, b) => b.duration_ms - a.duration_ms)
  if (slowest.length > 5) act.slowestMatches.delete(slowest.pop()!)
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
