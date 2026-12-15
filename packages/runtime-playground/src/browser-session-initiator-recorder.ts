import type { BrowserContext, CDPSession, Page, Request } from "playwright"
import { sanitizeBrowserResultValue } from "./browser-result-sanitization.js"
import { indexWebpackModules, resolveWebpackModule } from "./browser-session-webpack-modules.js"

export const MAX_INITIATOR_REQUESTS = 20_000
const MAX_FRAMES = 24
const CDP_STACK_SIZE = 128
const CDP_ASYNC_DEPTH = 32
const MAX_SCRIPT_BYTES = 10 * 1024 * 1024
const MAX_CACHE_BYTES = 32 * 1024 * 1024
const MAX_SCRIPTS = 2048
const CDP_OPTIONS = { timeout: 500 }
const MATCH_WINDOW_MS = 2000

export interface InitiatorFrame {
  function: string
  url: string
  line: number
  column: number
  module?: string
  async?: string
  frames?: number
}

export function collapseInitiatorFrames(frames: readonly InitiatorFrame[]): InitiatorFrame[] {
  const collapsed: InitiatorFrame[] = []
  for (const frame of frames) {
    const previous = collapsed.at(-1)
    if (previous && (frame.module ? frame.module === previous.module : !previous.module && frame.url === previous.url)) {
      previous.frames = (previous.frames ?? 1) + 1
      if (frame.async) previous.async ??= frame.async
    } else {
      if (collapsed.length === MAX_FRAMES) break
      collapsed.push({ ...frame })
    }
  }
  return collapsed
}

interface StackTrace {
  description?: string
  callFrames: { functionName: string; url: string; scriptId: string; lineNumber: number; columnNumber: number }[]
  parent?: StackTrace
}

export interface InitiatorMatch {
  stack?: Promise<InitiatorFrame[] | undefined>
}

type Timed<T> = { value: T; time: number }
type Stack = NonNullable<InitiatorMatch["stack"]>
interface PageMatches {
  listening: boolean
  requests: Map<string, Timed<InitiatorMatch>[]>
  events: Map<string, Timed<Stack | undefined>[]>
}

/** Both streams are ordered within a page, but either can arrive first. Playwright doesn't expose CDP request ids. */
function match<T, U>(key: string, value: T, own: Map<string, Timed<T>[]>, other: Map<string, Timed<U>[]>, pair: (a: T, b: U) => void): void {
  const now = performance.now()
  const queued = other.get(key)
  while (queued?.length) {
    const first = queued.shift()!
    if (!queued.length) other.delete(key)
    if (now - first.time <= MATCH_WINDOW_MS) {
      pair(value, first.value)
      return
    }
  }
  const waiting = own.get(key) ?? []
  while (waiting.length && now - waiting[0].time > MATCH_WINDOW_MS) waiting.shift()
  waiting.push({ value, time: now })
  own.set(key, waiting)
}

function requestKey(method: string, url: string): string | undefined {
  if (!/^https?:/i.test(url) || url.length > 8192) return undefined
  try {
    const parsed = new URL(url)
    parsed.hash = ""
    return `${method} ${parsed.href}`
  } catch {
    return undefined
  }
}

function frameText(value: string, key = ""): string {
  return sanitizeBrowserResultValue(value.split(/[?#\r\n]/, 1)[0].slice(0, 500), key)
}

export class BrowserSessionInitiatorRecorder {
  private readonly pages = new Map<Page, PageMatches>()
  private readonly sessions = new Set<CDPSession>()
  private readonly tasks = new Set<Stack>()
  private stopped = false
  private requestCount = 0
  private eventCount = 0
  private scriptCount = 0
  private cacheBytes = 0

  constructor(private readonly context: BrowserContext) {}

  async start(): Promise<void> {
    this.context.on("page", this.attach)
    await Promise.all(this.context.pages().map(this.attach))
  }

  request(request: Request): InitiatorMatch | undefined {
    if (this.requestCount >= MAX_INITIATOR_REQUESTS || this.stopped) return undefined
    this.requestCount++
    const entry: InitiatorMatch = {}
    if (request.redirectedFrom() || request.serviceWorker()) return entry
    // frame() is not always available for the initial navigation of a popup.
    try {
      const matches = this.pages.get(request.frame().page())
      const key = matches && requestKey(request.method(), request.url())
      if (matches?.listening && key) match(key, entry, matches.requests, matches.events, (target, stack) => { target.stack = stack })
    } catch { /* Keep the request, without a stack. */ }
    return entry
  }

  stop(): void {
    this.stopped = true
    this.context.off("page", this.attach)
    this.pages.clear()
    for (const session of this.sessions) void session.detach().catch(() => undefined)
    this.sessions.clear()
  }

  private readonly attach = async (page: Page): Promise<void> => {
    if (this.stopped || this.pages.has(page)) return
    const matches: PageMatches = { listening: false, requests: new Map(), events: new Map() }
    this.pages.set(page, matches)
    page.once("close", () => this.pages.delete(page))
    try {
      const session = await this.context.newCDPSession(page)
      if (this.stopped) {
        void session.detach().catch(() => undefined)
        return
      }
      this.sessions.add(session)
      session.once("close", () => this.sessions.delete(session))
      const scripts = new Map<string, { startLine: number; startColumn: number; length?: number }>()
      const indexes = new Map<string, Promise<ReturnType<typeof indexWebpackModules> | undefined>>()
      session.on("Debugger.scriptParsed", ({ scriptId, startLine, startColumn, length }) => {
        if (scripts.size < MAX_SCRIPTS) scripts.set(scriptId, { startLine, startColumn, length })
      })
      session.on("Network.requestWillBeSent", ({ request, initiator, redirectResponse }) => {
        if (this.stopped || redirectResponse || initiator.type === "preflight" || this.eventCount >= MAX_INITIATOR_REQUESTS) return
        const key = requestKey(request.method, request.url)
        if (!key) return
        this.eventCount++
        // Include stackless CDP events in the FIFO so a later identical URL doesn't inherit the wrong stack.
        const stack = initiator.stack && this.tasks.size < 256 ? this.frames(session, scripts, indexes, initiator.stack).catch(() => undefined) : undefined
        if (stack) {
          this.tasks.add(stack)
          void stack.then(() => this.tasks.delete(stack))
        }
        match(key, stack, matches.events, matches.requests, (frames, target) => { target.stack = frames })
      })
      await session.send("Debugger.enable", {}, CDP_OPTIONS)
      await session.send("Debugger.setSkipAllPauses", { skip: true }, CDP_OPTIONS)
      await session.send("Debugger.setAsyncCallStackDepth", { maxDepth: CDP_ASYNC_DEPTH }, CDP_OPTIONS)
      // Older Chromium builds may not support this experimental Runtime command.
      await session.send("Runtime.setMaxCallStackSizeToCapture", { size: CDP_STACK_SIZE }, CDP_OPTIONS).catch(() => undefined)
      matches.listening = true
      await session.send("Network.enable", { maxPostDataSize: 0 }, CDP_OPTIONS)
    } catch {
      // A target can disappear while attaching. Capture is best effort.
      matches.listening = false
      matches.events.clear()
      matches.requests.clear()
    }
  }

  private async frames(
    session: CDPSession,
    scripts: Map<string, { startLine: number; startColumn: number; length?: number }>,
    indexes: Map<string, Promise<ReturnType<typeof indexWebpackModules> | undefined>>,
    stack: StackTrace,
  ): Promise<InitiatorFrame[] | undefined> {
    const frames: Promise<InitiatorFrame>[] = []
    // Only follow inline parents; resolving parentId would add a CDP round trip per stack boundary.
    for (let trace: StackTrace | undefined = stack; trace; trace = trace.parent) {
      const boundary = trace !== stack ? frameText(trace.description || "async") : undefined
      for (const [i, call] of trace.callFrames.entries()) {
        const frame: InitiatorFrame = {
          function: frameText(call.functionName), url: frameText(call.url, "url"), line: call.lineNumber + 1, column: call.columnNumber + 1,
          ...(i === 0 && boundary ? { async: boundary } : {}),
        }
        const script = scripts.get(call.scriptId)
        let index = indexes.get(call.scriptId)
        if (!index && script && this.scriptCount < MAX_SCRIPTS && !this.stopped) {
          this.scriptCount++
          index = this.loadIndex(session, call.scriptId, script.length).catch(() => undefined)
          indexes.set(call.scriptId, index)
        }
        frames.push(index && script ? index.then((loaded) => {
          const line = call.lineNumber - script.startLine
          const column = call.columnNumber - (line === 0 ? script.startColumn : 0)
          const module = loaded && resolveWebpackModule(loaded, line, column)
          if (module) frame.module = frameText(module)
          return frame
        }) : Promise.resolve(frame))
      }
    }
    return frames.length ? collapseInitiatorFrames(await Promise.all(frames)) : undefined
  }

  private async loadIndex(session: CDPSession, scriptId: string, length = MAX_SCRIPT_BYTES): Promise<ReturnType<typeof indexWebpackModules> | undefined> {
    // Reserve space before asking CDP so concurrent source fetches share the session budget.
    const reservation = length * 2
    if (length > MAX_SCRIPT_BYTES || this.cacheBytes + reservation > MAX_CACHE_BYTES) return undefined
    this.cacheBytes += reservation
    try {
      const { scriptSource } = await session.send("Debugger.getScriptSource", { scriptId }, CDP_OPTIONS)
      if (this.stopped || scriptSource.length > MAX_SCRIPT_BYTES || Buffer.byteLength(scriptSource) > MAX_SCRIPT_BYTES) return undefined
      const index = indexWebpackModules(scriptSource)
      // Only the lookup index is retained, not the full script source.
      const bytes = index.lineStarts.length * 8 + index.keys.reduce((sum, key) => sum + 64 + key.path.length * 2, 0)
      if (this.cacheBytes - reservation + bytes > MAX_CACHE_BYTES) return undefined
      this.cacheBytes += bytes
      return index
    } finally {
      this.cacheBytes -= reservation
    }
  }
}
