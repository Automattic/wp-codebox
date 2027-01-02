import { redactString } from "@automattic/wp-codebox-core"
import type { BrowserProbeErrorRecord, BrowserProbeNetworkRecord, BrowserProbeWebSocketRecord } from "./browser-artifacts.js"
import { browserCommandLivenessPolicy } from "./browser-liveness.js"
import { serializeBrowserConsoleMessage, serializeBrowserError, serializeBrowserFinishedRequest, serializeBrowserHeldResponse, serializeBrowserPendingRequest, serializeBrowserRequestFailure } from "./browser-metrics.js"
import type { BrowserNetworkBodyCapture } from "./browser-network-capture.js"
import { createHash, X509Certificate } from "node:crypto"
import type { Browser, BrowserContext, Page, Request, Response } from "playwright"
import { assertPlaywrightBrowserReady, playwrightBrowserChannel } from "./playwright-browser-provenance.js"

export async function launchChromiumBrowser(options: { args?: string[]; ownerHandlesSignals?: boolean } = {}): Promise<Browser> {
  const { chromium } = await import("playwright")
  const channel = playwrightBrowserChannel()
  await assertPlaywrightBrowserReady({ channel })
  const launchOptions = {
    ...(channel ? { channel } : {}),
    ...(options.args?.length ? { args: options.args } : {}),
    ...(options.ownerHandlesSignals ? { handleSIGINT: false, handleSIGTERM: false } : {}),
  }
  return chromium.launch(Object.keys(launchOptions).length ? launchOptions : undefined)
}

/** Chromium switch that accepts one certificate, by the hash of its public key, and keeps checking all others. */
export function trustedCertificateArg(pem: string): string {
  const key = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" })
  return `--ignore-certificate-errors-spki-list=${createHash("sha256").update(key).digest("base64")}`
}

export function chromiumBrowserMetadata(browser: Browser): { name: "chromium"; channel: string; version: string } {
  return {
    name: "chromium",
    channel: playwrightBrowserChannel() ?? "bundled",
    version: browser.version(),
  }
}

export interface BrowserNavigationTracker {
  navigating(): boolean
  waitForSettlement(timeoutMs: number): Promise<boolean>
  dispose(): void
}

export type BrowserHtmlCaptureResult = {
  status: "captured"
  html: string
  attempts: number
  waitedMs: number
  navigationObserved: boolean
} | {
  status: "navigation_unsettled"
  attempts: number
  waitedMs: number
  navigationObserved: true
  reason: string
}

export function trackBrowserNavigation(page: Page): BrowserNavigationTracker {
  const active = new Set<Request>()
  const waiters = new Set<() => void>()
  const notify = () => {
    if (active.size > 0) return
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  const onRequest = (request: Request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) active.add(request)
  }
  const onRequestFailed = (request: Request) => {
    if (!active.has(request)) return
    active.clear()
    notify()
  }
  const onDomContentLoaded = () => {
    active.clear()
    notify()
  }
  page.on("request", onRequest)
  page.on("requestfailed", onRequestFailed)
  page.on("domcontentloaded", onDomContentLoaded)

  return {
    navigating: () => active.size > 0,
    async waitForSettlement(timeoutMs) {
      if (active.size === 0) return true
      if (timeoutMs <= 0) return false
      return await new Promise<boolean>((resolve) => {
        let timeout: ReturnType<typeof setTimeout> | undefined
        const settled = () => {
          if (timeout) clearTimeout(timeout)
          waiters.delete(settled)
          resolve(true)
        }
        waiters.add(settled)
        if (active.size === 0) {
          settled()
          return
        }
        timeout = setTimeout(() => {
          waiters.delete(settled)
          resolve(false)
        }, timeoutMs)
      })
    },
    dispose() {
      page.off("request", onRequest)
      page.off("requestfailed", onRequestFailed)
      page.off("domcontentloaded", onDomContentLoaded)
      active.clear()
      notify()
    },
  }
}

export async function captureBrowserPageHtml(page: Page, navigation: BrowserNavigationTracker, timeoutMs: number): Promise<BrowserHtmlCaptureResult> {
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, timeoutMs)
  let attempts = 0
  let navigationObserved = navigation.navigating()
  let reason = "Navigation did not settle before the browser capture budget expired."

  while (true) {
    if (navigation.navigating()) {
      navigationObserved = true
      const settled = await navigation.waitForSettlement(Math.max(0, deadline - Date.now()))
      if (!settled) return { status: "navigation_unsettled", attempts, waitedMs: Date.now() - startedAt, navigationObserved: true, reason }
    }

    attempts += 1
    try {
      const content = await captureBrowserContentWithin(page, Math.max(0, deadline - Date.now()))
      if (content.status === "timeout") {
        return { status: "navigation_unsettled", attempts, waitedMs: Date.now() - startedAt, navigationObserved: true, reason: "page.content did not settle before the browser capture budget expired." }
      }
      return { status: "captured", html: content.html, attempts, waitedMs: Date.now() - startedAt, navigationObserved }
    } catch (error) {
      if (!browserContentNavigationRace(error)) throw error
      navigationObserved = true
      reason = error instanceof Error ? error.message : String(error)
      const remainingMs = Math.max(0, deadline - Date.now())
      if (remainingMs <= 0) return { status: "navigation_unsettled", attempts, waitedMs: Date.now() - startedAt, navigationObserved: true, reason }
      if (!navigation.navigating()) await page.waitForTimeout(Math.min(10, remainingMs))
      const settled = await navigation.waitForSettlement(remainingMs)
      if (!settled || Date.now() >= deadline) return { status: "navigation_unsettled", attempts, waitedMs: Date.now() - startedAt, navigationObserved: true, reason }
    }
  }
}

async function captureBrowserContentWithin(page: Page, timeoutMs: number): Promise<{ status: "captured"; html: string } | { status: "timeout" }> {
  if (timeoutMs <= 0) return { status: "timeout" }
  const content = page.content()
  content.catch(() => undefined)
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      content.then((html) => ({ status: "captured" as const, html })),
      new Promise<{ status: "timeout" }>((resolve) => {
        timeout = setTimeout(() => resolve({ status: "timeout" }), timeoutMs)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function browserContentNavigationRace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /page\.content: Unable to retrieve content because the page is navigating and changing the content\./i.test(message)
}

export function attachBrowserCaptureListeners({
  captureConsole,
  captureErrors,
  captureNetwork,
  captureWebSocket,
  consoleMessages,
  errors,
  network,
  networkTasks,
  onConsole,
  onNetwork,
  onPageError,
  onWebSocket,
  page,
  webSockets,
  blockedPattern,
  policyBlockedRequests,
  policyBlockedUrls,
}: {
  captureConsole: boolean
  captureErrors: boolean
  captureNetwork: boolean
  captureWebSocket?: boolean
  consoleMessages: Record<string, unknown>[]
  errors: BrowserProbeErrorRecord[]
  network: BrowserProbeNetworkRecord[]
  networkTasks?: Array<Promise<void>>
  onConsole?: () => void
  onNetwork?: () => void
  onPageError?: () => void
  onWebSocket?: () => void
  page: Page
  webSockets?: BrowserProbeWebSocketRecord[]
  /** Names the request block pattern that aborted a request, so its network entry can say so. */
  blockedPattern?: (request: Request) => string | undefined
  policyBlockedRequests?: WeakSet<Request>
  policyBlockedUrls?: Set<string>
}): void {
  if (captureConsole) {
    page.on("console", (message) => {
      onConsole?.()
      consoleMessages.push(serializeBrowserConsoleMessage(message))
    })
  }
  if (captureErrors) {
    page.on("pageerror", (error) => {
      onPageError?.()
      errors.push(serializeBrowserError("pageerror", error))
    })
  }
  if (captureNetwork) {
    attachBrowserNetworkRecorder(page, {
      record: (record, request) => {
        onNetwork?.()
        if (record.type === "requestfailed" && policyBlockedRequests?.has(request)) {
          policyBlockedUrls?.add(request.url())
        }
        const pattern = blockedPattern?.(request)
        network.push(pattern === undefined ? record : { ...record, blocked: true, blockedPattern: pattern })
      },
      onTask: (_request, task) => networkTasks?.push(task),
    })
  }
  if (captureWebSocket && webSockets) {
    page.on("websocket", (socket) => {
      onWebSocket?.()
      const record = createBrowserWebSocketRecord(socket.url(), new Date().toISOString())
      webSockets.push(record)
      socket.on("framesent", ({ payload }) => {
        onWebSocket?.()
        record.framesSent += 1
        record.bytesSent += browserWebSocketPayloadBytes(payload)
        record.lastFrameAt = new Date().toISOString()
      })
      socket.on("framereceived", ({ payload }) => {
        onWebSocket?.()
        record.framesReceived += 1
        record.bytesReceived += browserWebSocketPayloadBytes(payload)
        record.lastFrameAt = new Date().toISOString()
      })
      socket.on("socketerror", () => {
        onWebSocket?.()
        record.errors += 1
        record.lastErrorAt = new Date().toISOString()
      })
      socket.on("close", () => {
        onWebSocket?.()
        record.closedAt = new Date().toISOString()
      })
    })
  }
}

const UNFINISHED_RESPONSE_MS = 250

/** Probe/actions use page scope; interactive sessions use context scope. */
export function attachBrowserNetworkRecorder(source: Page | BrowserContext, options: {
  record: (record: BrowserProbeNetworkRecord, request: Request) => void
  onStart?: (request: Request) => void
  onTask?: (request: Request, task: Promise<void>) => void
  includePending?: boolean
  admitPending?: (request: Request) => boolean
  shouldRecord?: (request: Request) => boolean
  settle?: () => Promise<void>
  bodyCapture?: BrowserNetworkBodyCapture
  /** The body of a failed response, when it was read on arrival. */
  heldBody?: (response: Response) => string | undefined
}): () => Promise<void> {
  const pending = new Map<Request, { startedAt: string; response?: Response }>()
  /** Logged before they finished, which some do later. */
  const logged = new WeakSet<Request>()
  const onRequest = (request: Request) => {
    if (options.includePending) pending.set(request, { startedAt: new Date().toISOString() })
    options.onStart?.(request)
    if (options.admitPending?.(request)) pending.set(request, { startedAt: new Date().toISOString() })
  }
  const onResponse = (response: Response) => {
    const entry = pending.get(response.request())
    if (entry) entry.response = response
    const body = options.heldBody?.(response)
    if (!entry || body === undefined || !options.bodyCapture) return
    // Give it a moment to finish, for a record with its size and timing; then log it without them.
    const { bodyCapture } = options
    const task = new Promise<void>((done) => setTimeout(done, UNFINISHED_RESPONSE_MS)).then(async () => {
      if (!pending.has(response.request()) || options.shouldRecord?.(response.request()) === false) return
      const record = await serializeBrowserHeldResponse(response, body, bodyCapture)
      if (pending.delete(response.request())) {
        logged.add(response.request())
        options.record(record, response.request())
      }
    }).catch(() => undefined)
    options.onTask?.(response.request(), task)
  }
  const onFinished = (request: Request) => {
    if (logged.has(request) || options.shouldRecord?.(request) === false) return
    const entry = pending.get(request)
    const timestamp = new Date().toISOString()
    const task = serializeBrowserFinishedRequest(request, timestamp, { bodyCapture: options.bodyCapture }).then((record) => {
      if (!entry || pending.delete(request)) options.record(record, request)
    }).catch(() => undefined)
    options.onTask?.(request, task)
  }
  const onFailed = (request: Request) => {
    if (logged.has(request)) return
    pending.delete(request)
    if (options.shouldRecord?.(request) === false) return
    options.record(serializeBrowserRequestFailure(request, new Date().toISOString()), request)
  }
  if (options.onStart || options.includePending || options.admitPending) source.on("request", onRequest)
  if (options.includePending || options.admitPending) source.on("response", onResponse)
  source.on("requestfinished", onFinished)
  source.on("requestfailed", onFailed)
  return async () => {
    source.off("request", onRequest)
    source.off("response", onResponse)
    source.off("requestfinished", onFinished)
    source.off("requestfailed", onFailed)
    const timestamp = new Date().toISOString()
    await options.settle?.()
    for (const [request, entry] of pending) {
      options.record(serializeBrowserPendingRequest(request, entry.response, entry.startedAt, timestamp), request)
    }
    pending.clear()
  }
}

export function createBrowserWebSocketRecord(url: string, openedAt: string): BrowserProbeWebSocketRecord {
  return {
    url: redactBrowserWebSocketUrl(url),
    openedAt,
    framesSent: 0,
    framesReceived: 0,
    bytesSent: 0,
    bytesReceived: 0,
    errors: 0,
  }
}

export function browserWebSocketPayloadBytes(payload: string | Buffer): number {
  return typeof payload === "string" ? Buffer.byteLength(payload, "utf8") : payload.byteLength
}

function redactBrowserWebSocketUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const search = [...parsed.searchParams.keys()].length > 0
      ? `?${[...parsed.searchParams.keys()].map((key) => `${encodeURIComponent(key)}=[redacted]`).join("&")}`
      : ""
    return `${parsed.origin}${parsed.pathname}${search}${parsed.hash ? "#[redacted]" : ""}`
  } catch {
    return redactString(url, { redactAllUrlQueryValues: true, redactUrlHash: true, redactQueryAssignments: true })
  }
}

export async function settleBrowserNetworkTasks(networkTasks: Array<Promise<void>>, timeoutMs = browserCommandLivenessPolicy().networkSettleTimeoutMs): Promise<void> {
  if (networkTasks.length === 0) {
    return
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled(networkTasks),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timeout) {
      clearTimeout(timeout)
    }
  }
}
