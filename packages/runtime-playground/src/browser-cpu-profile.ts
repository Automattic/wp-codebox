import type { Page } from "playwright"

import type { BrowserArtifactSession } from "./browser-artifact-session.js"
import { artifactJson } from "./artifact-bundle-writer.js"
import { sanitizeBrowserResultValue } from "./browser-result-sanitization.js"
import { positiveIntegerArg } from "./command-args.js"

/** Capture value that records a V8 sampling CPU profile over CDP. */
export const BROWSER_CPU_PROFILE_CAPTURE = "cpu-profile"
/** Default sampling interval in microseconds. */
export const BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US = 100
const BROWSER_CPU_PROFILE_TOP_N = 20
const BROWSER_CPU_PROFILE_WINDOW_TOP_N = 3

/** Subset of the CDP Profiler.Profile shape this module reads. */
export interface BrowserCpuProfile {
  nodes: Array<{
    id: number
    callFrame: { functionName: string; scriptId: string; url: string; lineNumber: number; columnNumber: number }
    hitCount?: number
    children?: number[]
  }>
  startTime: number
  endTime: number
  samples?: number[]
  timeDeltas?: number[]
}

export interface BrowserCpuProfileTotals {
  samples: number
  profiledMs: number
  jsMs: number
  programMs: number
  gcMs: number
  idleMs: number
}

export interface BrowserCpuProfileScriptEntry {
  url: string
  selfMs: number
}

export interface BrowserCpuProfileFunctionEntry {
  function: string
  functionName: string
  url: string
  line: number
  selfMs: number
}

export interface BrowserCpuProfileWindow {
  from: string
  to: string
  startMs: number
  endMs: number
  jsMs: number
  programMs: number
  gcMs: number
  idleMs: number
  topScripts: BrowserCpuProfileScriptEntry[]
}

export interface BrowserCpuProfileSummary {
  schema: "wp-codebox/browser-cpu-profile-summary/v1"
  samplingIntervalUs: number
  totals: BrowserCpuProfileTotals
  scripts: BrowserCpuProfileScriptEntry[]
  functions: BrowserCpuProfileFunctionEntry[]
  windows: BrowserCpuProfileWindow[]
}

export interface BrowserCpuProfileMark {
  name: string
  timestamp: string
}

export interface BrowserCpuProfiler {
  /** Stops the profiler once; later calls return the first result. */
  stop(marks: BrowserCpuProfileMark[]): Promise<{ profile: BrowserCpuProfile; summary: BrowserCpuProfileSummary } | undefined>
}

export function browserCpuProfileIntervalArg(args: string[]): number {
  return positiveIntegerArg(args, "cpu-profile-interval", BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US)
}

export async function startBrowserCpuProfiler(page: Page, samplingIntervalUs = BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US): Promise<BrowserCpuProfiler> {
  const session = await page.context().newCDPSession(page)
  await session.send("Profiler.enable")
  await session.send("Profiler.setSamplingInterval", { interval: samplingIntervalUs })
  const requestedAtMs = Date.now()
  await session.send("Profiler.start")
  // Wall-clock anchor for the profile clock, used to place probe checkpoints on the timeline.
  const startedAtMs = (requestedAtMs + Date.now()) / 2
  let result: Promise<{ profile: BrowserCpuProfile; summary: BrowserCpuProfileSummary } | undefined> | undefined
  return {
    stop(marks) {
      result ??= (async () => {
        try {
          const { profile } = await session.send("Profiler.stop") as { profile: BrowserCpuProfile }
          return { profile, summary: browserCpuProfileSummary(profile, { samplingIntervalUs, startedAtMs, marks }) }
        } finally {
          await session.detach().catch(() => undefined)
        }
      })()
      return result
    },
  }
}

export async function writeBrowserCpuProfileArtifacts(artifactSession: BrowserArtifactSession, captured: { profile: BrowserCpuProfile; summary: BrowserCpuProfileSummary }, maxBytes?: number): Promise<void> {
  if (maxBytes === undefined) {
    await artifactSession.writeJson("cpuProfile", "cpu-profile.cpuprofile", captured.profile)
  } else {
    const contents = artifactJson(sanitizeBrowserResultValue(captured.profile))
    if (Buffer.byteLength(contents) > maxBytes) throw new Error(`CPU profile exceeds the ${maxBytes}-byte artifact limit.`)
    await artifactSession.writeText("cpuProfile", "cpu-profile.cpuprofile", contents)
  }
  await artifactSession.writeJson("cpuProfileSummary", "cpu-profile-summary.json", captured.summary)
}

/** Summary totals exposed to `metric:` assertions, e.g. `metric:cpuProfile.jsMs<=500`. */
export function browserCpuProfileMetrics(summary: BrowserCpuProfileSummary | undefined): Record<string, number> {
  if (!summary) return {}
  return Object.fromEntries(Object.entries(summary.totals).map(([key, value]) => [`cpuProfile.${key}`, value]))
}

export function browserCpuProfileAssertionsNeedProfile(assertions: Array<{ type: string; name?: string }>): boolean {
  return assertions.some((assertion) => assertion.type === "metric" && typeof assertion.name === "string" && assertion.name.startsWith("cpuProfile."))
}

type SampleCategory = "program" | "gc" | "idle" | "root" | "js"

function sampleCategory(functionName: string): SampleCategory {
  switch (functionName) {
    case "(program)": return "program"
    case "(garbage collector)": return "gc"
    case "(idle)": return "idle"
    case "(root)": return "root"
    default: return "js"
  }
}

function scriptUrl(url: string): string {
  if (!url) return "(native)"
  return url.replace(/[?#].*$/, "")
}

function ms(us: number): number {
  return Math.round(us) / 1000
}

function topEntries<T extends { selfMs: number }>(entries: Map<string, T & { selfUs: number }>, key: (entry: T) => string, limit: number): T[] {
  return [...entries.values()]
    .sort((left, right) => right.selfUs - left.selfUs || key(left).localeCompare(key(right)))
    .slice(0, limit)
    .map(({ selfUs, ...entry }) => ({ ...entry, selfMs: ms(selfUs) }) as unknown as T)
}

export function browserCpuProfileSummary(profile: BrowserCpuProfile, options: { samplingIntervalUs: number; startedAtMs?: number; marks?: BrowserCpuProfileMark[] }): BrowserCpuProfileSummary {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  const timestamps: number[] = []
  let cursor = profile.startTime
  for (let index = 0; index < samples.length; index += 1) {
    cursor += deltas[index] ?? 0
    timestamps.push(cursor)
  }

  // Boundaries come from probe checkpoints, mapped from wall clock onto the profile clock.
  const boundaries: Array<{ name: string; at: number }> = []
  if (options.startedAtMs !== undefined) {
    for (const mark of options.marks ?? []) {
      const wall = Date.parse(mark.timestamp)
      if (!Number.isFinite(wall)) continue
      const at = profile.startTime + (wall - options.startedAtMs) * 1000
      // V8 can end the profile at its last sample, so checkpoints after it still split the timeline.
      if (at > profile.startTime) boundaries.push({ name: mark.name, at })
    }
  }
  boundaries.sort((left, right) => left.at - right.at || left.name.localeCompare(right.name))
  const endAt = Math.max(profile.endTime, ...boundaries.map((boundary) => boundary.at))
  const edges = [{ name: "profile-start", at: profile.startTime }, ...boundaries, { name: "profile-end", at: endAt }]
  const windows = edges.slice(1).map((edge, index) => ({ from: edges[index]!.name, to: edge.name, startUs: edges[index]!.at, endUs: edge.at, js: 0, program: 0, gc: 0, idle: 0, scripts: new Map<string, { url: string; selfMs: number; selfUs: number }>() }))

  const totals = { js: 0, program: 0, gc: 0, idle: 0, root: 0 }
  const scripts = new Map<string, { url: string; selfMs: number; selfUs: number }>()
  const functions = new Map<string, { function: string; functionName: string; url: string; line: number; selfMs: number; selfUs: number }>()
  let windowIndex = 0
  for (let index = 0; index < samples.length; index += 1) {
    const node = nodes.get(samples[index]!)
    if (!node) continue
    const start = timestamps[index]!
    const duration = Math.max(0, (index + 1 < samples.length ? timestamps[index + 1]! : profile.endTime) - start)
    const category = sampleCategory(node.callFrame.functionName)
    totals[category] += duration
    while (windowIndex < windows.length - 1 && start >= windows[windowIndex]!.endUs) windowIndex += 1
    const window = windows[windowIndex]
    if (window && category !== "root") window[category] += duration
    if (category !== "js") continue
    const url = scriptUrl(node.callFrame.url)
    const script = scripts.get(url) ?? { url, selfMs: 0, selfUs: 0 }
    script.selfUs += duration
    scripts.set(url, script)
    if (window) {
      const windowScript = window.scripts.get(url) ?? { url, selfMs: 0, selfUs: 0 }
      windowScript.selfUs += duration
      window.scripts.set(url, windowScript)
    }
    const functionName = node.callFrame.functionName || "(anonymous)"
    const line = node.callFrame.lineNumber + 1
    const label = `${functionName} @ ${url}:${line}`
    const fn = functions.get(label) ?? { function: label, functionName, url, line, selfMs: 0, selfUs: 0 }
    fn.selfUs += duration
    functions.set(label, fn)
  }

  return {
    schema: "wp-codebox/browser-cpu-profile-summary/v1",
    samplingIntervalUs: options.samplingIntervalUs,
    totals: {
      samples: samples.length,
      profiledMs: ms(Math.max(0, profile.endTime - profile.startTime)),
      jsMs: ms(totals.js),
      programMs: ms(totals.program),
      gcMs: ms(totals.gc),
      idleMs: ms(totals.idle),
    },
    scripts: topEntries(scripts, (entry) => entry.url, BROWSER_CPU_PROFILE_TOP_N),
    functions: topEntries(functions, (entry) => entry.function, BROWSER_CPU_PROFILE_TOP_N),
    windows: windows.map((window) => ({
      from: window.from,
      to: window.to,
      startMs: ms(window.startUs - profile.startTime),
      endMs: ms(window.endUs - profile.startTime),
      jsMs: ms(window.js),
      programMs: ms(window.program),
      gcMs: ms(window.gc),
      idleMs: ms(window.idle),
      topScripts: topEntries(window.scripts, (entry) => entry.url, BROWSER_CPU_PROFILE_WINDOW_TOP_N),
    })),
  }
}
