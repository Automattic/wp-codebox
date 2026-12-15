import type { InitiatorFrame } from "./browser-session-initiator-recorder.js"

export interface RequestEndpoint {
  method: string
  host: string
  path: string
}

interface InitiatorCount {
  initiator: string | null
  count: number
}

export interface DuplicateRequest extends RequestEndpoint {
  count: number
  total_duration_ms: number
  initiators: InitiatorCount[]
}

export interface RequestInitiatorSample extends RequestEndpoint {
  duration_ms: number
  frames?: InitiatorFrame[]
}

function isApplicationModule(module?: string): module is string {
  return !!module && !/(?:^|\/)node_modules(?:\/|$)/.test(module)
}

export function initiatorLabel(frames?: InitiatorFrame[], ignore: readonly string[] = []): string | undefined {
  const ignored = ({ module, url }: InitiatorFrame) => ignore.some((pattern) => (module ?? url).includes(pattern))
  const local = frames?.find((frame) => isApplicationModule(frame.module) && !ignored(frame))
    ?? frames?.find(({ module }) => isApplicationModule(module))
  if (local) return `${local.module}${local.function ? ` ${local.function}` : ""}`.slice(0, 500)
  const first = frames?.[0]
  const location = first && ignored(first)
    ? frames?.find((frame) => !frame.module && frame.url && !ignored(frame)) ?? first
    : first
  return location?.url ? `${location.url}:${location.line}` : undefined
}

export function initiatorCallerChain(frames?: InitiatorFrame[]): string {
  const modules = new Set<string>()
  for (const { module } of frames ?? []) {
    if (isApplicationModule(module)) modules.add(module)
    if (modules.size === 4) break
  }
  return [...modules].join(" > ")
}

function groupRequests(samples: Iterable<RequestInitiatorSample>, examples: boolean, ignore: readonly string[]) {
  const groups = new Map<string, RequestEndpoint & {
    count: number
    total_duration_ms: number
    max_duration_ms: number
    initiators: Map<string | null, InitiatorCount & { examples: InitiatorFrame[][] }>
  }>()
  for (const { method, host, path, duration_ms, frames } of samples) {
    const key = JSON.stringify([method, host, path])
    let group = groups.get(key)
    if (!group) {
      group = { method, host, path, count: 0, total_duration_ms: 0, max_duration_ms: 0, initiators: new Map() }
      groups.set(key, group)
    }
    group.count++
    group.total_duration_ms += duration_ms
    group.max_duration_ms = Math.max(group.max_duration_ms, duration_ms)
    const initiator = initiatorLabel(frames, ignore) ?? null
    let entry = group.initiators.get(initiator)
    if (!entry) {
      entry = { initiator, count: 0, examples: [] }
      group.initiators.set(initiator, entry)
    }
    entry.count++
    if (examples && frames?.length && entry.examples.length < 3) entry.examples.push(frames)
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.total_duration_ms - a.total_duration_ms)
}

function topInitiators<T extends InitiatorCount>(entries: Iterable<T>): T[] {
  return [...entries].sort((a, b) => b.count - a.count).slice(0, 5)
}

export function duplicateRequests(samples: Iterable<RequestInitiatorSample>, ignore: readonly string[] = []): DuplicateRequest[] {
  return groupRequests(samples, false, ignore).filter(({ count }) => count > 1).slice(0, 10)
    .map(({ method, host, path, count, total_duration_ms, initiators }) => ({
      method, host, path, count, total_duration_ms,
      initiators: topInitiators(initiators.values()).map(({ initiator, count }) => ({ initiator, count })),
    }))
}

export function requestInitiatorEndpoints(samples: Iterable<RequestInitiatorSample>, ignore: readonly string[] = []) {
  return groupRequests(samples, true, ignore).slice(0, 200).map(({ initiators, ...endpoint }) => ({
    ...endpoint,
    initiators: topInitiators(initiators.values()).map((entry) => ({ ...entry, caller_chain: initiatorCallerChain(entry.examples[0]) })),
  }))
}
