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

export function initiatorLabel(frames?: InitiatorFrame[]): string | undefined {
  const local = frames?.find(({ module }) => module && !/(?:^|\/)node_modules(?:\/|$)/.test(module))
  if (local) return `${local.module}${local.function ? ` ${local.function}` : ""}`.slice(0, 500)
  const first = frames?.[0]
  return first?.url ? `${first.url}:${first.line}` : undefined
}

function groupRequests(samples: Iterable<RequestInitiatorSample>, examples: boolean) {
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
    const initiator = initiatorLabel(frames) ?? null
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

export function duplicateRequests(samples: Iterable<RequestInitiatorSample>): DuplicateRequest[] {
  return groupRequests(samples, false).filter(({ count }) => count > 1).slice(0, 10)
    .map(({ method, host, path, count, total_duration_ms, initiators }) => ({
      method, host, path, count, total_duration_ms,
      initiators: topInitiators(initiators.values()).map(({ initiator, count }) => ({ initiator, count })),
    }))
}

export function requestInitiatorEndpoints(samples: Iterable<RequestInitiatorSample>) {
  return groupRequests(samples, true).slice(0, 200).map(({ initiators, ...endpoint }) => ({
    ...endpoint, initiators: topInitiators(initiators.values()),
  }))
}
