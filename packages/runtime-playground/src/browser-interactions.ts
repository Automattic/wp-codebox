import { inspectBrowserElement, type BrowserElementInspection } from "./browser-element-inspection.js"
import { BROWSER_EVALUATE_DEFAULT_MAX_RESULT_BYTES, type BrowserInteractionStep } from "@automattic/wp-codebox-core"
import { now, truncateUtf8 } from "@automattic/wp-codebox-core/internals"
import type { Frame, Locator, Page } from "playwright"
import { browserActionLoadState, browserDeepEqual, browserStepTimeoutMs, durationStringMs, sanitizeScreenshotName } from "./browser-actions.js"
import type { BrowserEditorMutationSummary, BrowserEvaluateResult, BrowserProbeErrorRecord, BrowserStepAssertion, BrowserStepReadiness, BrowserStepRecord } from "./browser-artifacts.js"
import { browserCommandLivenessPolicy, withBrowserCommandLiveness } from "./browser-liveness.js"
import type { BrowserPointerPoint, BrowserPresentation } from "./browser-presentation.js"
import { executeBrowserAnnotation } from "./browser-annotations.js"
import { browserTargetLocator, isStrictTargetError, withBrowserTargetDiagnostics } from "./browser-step-target.js"
import { executeBrowserApiRequest, type BrowserApiRequestHostPolicy, type BrowserApiRequestResult } from "./browser-api-request.js"
import type { BrowserRequestBlocker } from "./browser-request-blocks.js"

export interface BrowserStepOutcome {
  assertion?: BrowserStepAssertion
  readiness?: BrowserPaintedReadinessSummary
  target?: BrowserStepRecord["target"]
  screenshot?: string
  screenshotIsDefault?: boolean
  screenshotFallback?: { reason: string; mode: "page-screenshot" }
  verifierResult?: string
  error?: BrowserProbeErrorRecord
  editorMutation?: BrowserEditorMutationSummary
  /** Structured output of an `apiRequest` step. */
  apiRequest?: BrowserApiRequestResult
  /** Structured output of an `evaluate` step. */
  evaluate?: BrowserEvaluateResult
  /** Structured output of an `inspect` step. */
  inspection?: BrowserElementInspection
}

export interface BrowserStepScreenshotWriterResult {
  path: string
  isDefault: boolean
}

/** Optional per-run services a step executor can use. */
export interface BrowserStepExecutorServices {
  /** Backs `blockRequests`, `unblockRequests`, and `navigate.block`; those steps fail without it. */
  requestBlocker?: BrowserRequestBlocker
  /** Decides which hosts an `apiRequest` step may read. */
  apiRequestHostPolicy?: BrowserApiRequestHostPolicy
  screenshotStyle?: string
  recordPointer?: (point: BrowserPointerPoint) => void
}

export type BrowserStepScreenshotWriter = (fileName: string, write: (path: string) => Promise<void>) => Promise<BrowserStepScreenshotWriterResult>

type BrowserPaintedReadinessSummary = BrowserStepReadiness
type BrowserPaintedReadinessWait = "painted" | `frame-painted:${string}` | `frame-url-painted:${string}`

interface BrowserPaintedReadinessTarget {
  mode: "page" | "frame-selector" | "frame-url"
  frame: Page | Frame
  selector?: string
  urlFragment?: string
}

/**
 * Compiles and runs `evaluate` step source. Tries an expression first so a
 * complete value (e.g. an async IIFE whose body contains nested `return`
 * statements) evaluates to itself, and falls back to a statement body only
 * when the source cannot parse as an expression. Self-contained on purpose:
 * passed to `page.evaluate`, which serializes it into the page.
 */
export function runBrowserEvaluateSource(source: string): Promise<unknown> {
  try {
    return new Function(`return (async () => (\n${source}\n))()`)()
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error
    }
    return new Function(`return (async () => {\n${source}\n})()`)()
  }
}

export async function executeBrowserInteractionStep(
  page: Page,
  step: BrowserInteractionStep,
  baseUrl: string,
  stepTimeoutMs: number,
  writeScreenshot: BrowserStepScreenshotWriter,
  videoCapture = false,
  presentation?: BrowserPresentation,
  services: BrowserStepExecutorServices = {},
): Promise<BrowserStepOutcome> {
  const timeout = browserStepTimeoutMs(step, stepTimeoutMs)
  // Runs in Node through the context's request API; it never touches page JS or a locator.
  if (step.kind === "apiRequest") return { apiRequest: await executeBrowserApiRequest(page.request, step, timeout, services.apiRequestHostPolicy) }
  const locator = browserTargetLocator(page, step, step.kind === "click" || step.kind === "hover" ? step.text : undefined)
    ?? (step.kind === "waitFor" && typeof step.waitFor === "string" && step.waitFor.startsWith("selector:")
      ? browserTargetLocator(page, { selector: step.waitFor.slice("selector:".length), nth: step.nth }) : undefined)
  const operation = () => runBrowserInteractionStep(page, step, locator, baseUrl, timeout, writeScreenshot, videoCapture, presentation, services)
  return step.kind === "drag" || step.kind === "annotate" ? operation() : withBrowserTargetDiagnostics(locator, operation)
}

async function runBrowserInteractionStep(
  page: Page,
  step: BrowserInteractionStep,
  locator: Locator | undefined,
  baseUrl: string,
  timeout: number,
  writeScreenshot: BrowserStepScreenshotWriter,
  videoCapture: boolean,
  presentation: BrowserPresentation | undefined,
  services: BrowserStepExecutorServices,
): Promise<BrowserStepOutcome> {
  const requireBlocker = () => {
    if (!services.requestBlocker) throw new Error(`wordpress.browser-actions ${step.kind === "navigate" ? "navigate block" : step.kind} requires request blocking, which this step executor does not provide`)
    return services.requestBlocker
  }
  const requireTarget = () => {
    if (!locator) throw new Error(`wordpress.browser-actions ${step.kind} requires an element target`)
    return locator
  }
  switch (step.kind) {
    case "navigate": {
      const url = resolveBrowserActionUrl((step.url ?? "").trim(), baseUrl)
      if (Array.isArray(step.block)) await requireBlocker().blockForNavigation(step.block)
      const waitFor = step.waitFor
      if (isPaintedReadinessWait(waitFor)) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout })
        return { readiness: await waitForPaintedReadiness(page, waitFor, timeout) }
      }
      await page.goto(url, { waitUntil: browserActionLoadState(waitFor), timeout })
      return {}
    }
    case "back": {
      await page.goBack({ waitUntil: browserActionLoadState(step.waitFor), timeout })
      return {}
    }
    case "forward": {
      await page.goForward({ waitUntil: browserActionLoadState(step.waitFor), timeout })
      return {}
    }
    case "reload": {
      await page.reload({ waitUntil: browserActionLoadState(step.waitFor), timeout })
      return {}
    }
    case "click": {
      const locator = requireTarget()
      await preparePresentedTarget(page, locator, presentation, timeout, services.recordPointer)
      await locator.click({ timeout })
      return {}
    }
    case "hover": {
      const locator = requireTarget()
      await preparePresentedTarget(page, locator, presentation, timeout, services.recordPointer)
      await locator.hover({ timeout })
      return {}
    }
    case "fill": {
      const locator = requireTarget()
      await preparePresentedTarget(page, locator, presentation, timeout, services.recordPointer)
      if (presentation?.typing?.applyToFill) await locator.pressSequentially(String(step.value ?? ""), { timeout, delay: presentation.typing.delayMs ?? 0 })
      else await locator.fill(String(step.value ?? ""), { timeout })
      return {}
    }
    case "type": {
      const locator = requireTarget()
      await preparePresentedTarget(page, locator, presentation, timeout)
      await locator.click({ timeout })
      await locator.pressSequentially(String(step.value ?? ""), { timeout, delay: presentation?.typing?.delayMs ?? 0 })
      return {}
    }
    case "press": {
      const key = String(step.key ?? "")
      if (locator) {
        await locator.press(key, { timeout })
      } else {
        await page.keyboard.press(key)
      }
      return {}
    }
    case "drag": {
      const source = typeof step.from === "string" ? page.locator(step.from)
        : step.from ? browserTargetLocator(page, step.from) : requireTarget()
      if (!source) throw new Error("wordpress.browser-actions drag requires a source locator")
      if (step.to && !("x" in step.to && "y" in step.to)) {
        const destination = browserTargetLocator(page, step.to)
        if (!destination) throw new Error("wordpress.browser-actions drag requires a destination locator")
        await withBrowserTargetDiagnostics([source, destination], () => source.dragTo(destination, { timeout }))
      } else if (step.to) {
        const box = await withBrowserTargetDiagnostics(source, () => source.boundingBox({ timeout }))
        const startX = box ? box.x + box.width / 2 : 0
        const startY = box ? box.y + box.height / 2 : 0
        await page.mouse.move(startX, startY)
        await page.mouse.down()
        await page.mouse.move(step.to.x, step.to.y, { steps: 8 })
        await page.mouse.up()
      }
      return {}
    }
    case "select": {
      const locator = requireTarget()
      await preparePresentedTarget(page, locator, presentation, timeout)
      const values = Array.isArray(step.values) ? step.values : [String(step.value ?? "")]
      await locator.selectOption(values, { timeout })
      return {}
    }
    case "scroll": {
      if (locator) {
        await locator.evaluate(async (target, { behavior, block, durationMs }) => {
          if (!durationMs) {
            target.scrollIntoView({ behavior: durationMs === 0 ? "instant" : behavior, block })
          } else {
            // Use native alignment (including nested scrollers and scroll margins)
            // to resolve the destination, then interpolate the scroll offsets.
            const offsets: Array<{ element: Element; x: number; y: number; dx: number; dy: number }> = []
            for (let element: Element | null = target.parentElement; element; ) {
              offsets.push({ element, x: element.scrollLeft, y: element.scrollTop, dx: 0, dy: 0 })
              const root = element.getRootNode()
              element = element.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
            }
            if (document.scrollingElement && !offsets.some(({ element }) => element === document.scrollingElement)) {
              const element = document.scrollingElement
              offsets.push({ element, x: element.scrollLeft, y: element.scrollTop, dx: 0, dy: 0 })
            }
            target.scrollIntoView({ behavior: "instant", block })
            const moved = offsets.filter((offset) => {
              offset.dx = offset.element.scrollLeft - offset.x
              offset.dy = offset.element.scrollTop - offset.y
              return offset.dx || offset.dy
            })
            for (const { element, x, y } of moved) element.scrollTo({ left: x, top: y, behavior: "instant" })
            const start = performance.now()
            let progress = 0
            while (progress < 1) {
              await new Promise<void>(resolve => setTimeout(resolve, 16))
              progress = Math.min(1, (performance.now() - start) / durationMs)
              const eased = progress * (2 - progress)
              for (const { element, x, y, dx, dy } of moved) element.scrollTo({ left: x + dx * eased, top: y + dy * eased, behavior: "instant" })
            }
          }
          let quiet = 0
          let previous = target.getBoundingClientRect()
          for (let frames = 0; quiet < 3 && frames < 60; frames++) {
            await new Promise<void>(resolve => setTimeout(resolve, 16))
            const current = target.getBoundingClientRect()
            quiet = current.x === previous.x && current.y === previous.y ? quiet + 1 : 0
            previous = current
          }
        }, { behavior: step.behavior ?? "smooth", block: typeof step.block === "string" ? step.block : "center", durationMs: step.durationMs }, { timeout })
        return {}
      }
      await page.evaluate(async ({ position, by, behavior, durationMs }) => {
        if (durationMs === 0 || (durationMs === undefined && behavior === "instant")) {
          window.scrollTo({ left: by ? window.scrollX + by.x : 0, top: position === "bottom" ? document.documentElement.scrollHeight : by ? window.scrollY + by.y : 0, behavior: "instant" })
        } else {
          const startX = window.scrollX, startY = window.scrollY
          const endX = by ? startX + by.x : 0
          const endY = position === "bottom" ? document.documentElement.scrollHeight : by ? startY + by.y : 0
          const duration = durationMs ?? 500, start = performance.now()
          let progress = 0
          while (progress < 1) {
            await new Promise<void>(resolve => setTimeout(resolve, 16))
            progress = Math.min(1, (performance.now() - start) / duration)
            const eased = progress * (2 - progress)
            window.scrollTo({ left: startX + (endX - startX) * eased, top: startY + (endY - startY) * eased, behavior: "instant" })
          }
        }
        let quiet = 0, lastX = window.scrollX, lastY = window.scrollY
        for (let frames = 0; quiet < 3 && frames < 60; frames++) {
          await new Promise<void>(resolve => setTimeout(resolve, 16))
          if (window.scrollY === lastY && window.scrollX === lastX) quiet++
          else quiet = 0
          lastX = window.scrollX
          lastY = window.scrollY
        }
      }, { position: step.position, by: step.by, behavior: step.behavior ?? "smooth", durationMs: step.durationMs })
      return {}
    }
    case "pause": {
      if (step.durationMs) await page.waitForTimeout(step.durationMs)
      return {}
    }
    case "waitFor": {
      return await browserStepWaitFor(page, step, locator, timeout)
    }
    case "evaluate": {
      const result = await page.evaluate(runBrowserEvaluateSource, String(step.expression ?? ""))
      const serialized = JSON.stringify(result) ?? "null"
      const bytes = Buffer.byteLength(serialized, "utf8")
      const maxResultBytes = step.maxResultBytes ?? BROWSER_EVALUATE_DEFAULT_MAX_RESULT_BYTES
      const truncated = bytes > maxResultBytes
      const evaluate: BrowserEvaluateResult = {
        ...(step.as !== undefined ? { as: step.as } : {}),
        result: truncated ? truncateUtf8(serialized, maxResultBytes) : JSON.parse(serialized),
        bytes,
        truncated,
      }
      if (Object.prototype.hasOwnProperty.call(step, "assert")) {
        const passed = browserDeepEqual(result, step.assert)
        return {
          assertion: { kind: "evaluate", expression: step.expression, expected: step.assert, actual: result, passed },
          evaluate,
        }
      }
      return { evaluate }
    }
    case "expect": {
      const state = step.state ?? "visible"
      const passed = await browserExpectState(requireTarget(), state, timeout)
      return { assertion: { kind: "expect", ...browserStepTargetRecord(step), state, passed } }
    }
    case "inspect":
      return { inspection: await inspectBrowserElement(requireTarget(), timeout) }
    case "assertObservation":
      return {}
    case "screenshot": {
      const readiness = isPaintedReadinessWait(step.waitFor) ? await waitForPaintedReadiness(page, step.waitFor, timeout) : undefined
      const frameTarget = await screenshotFrameTarget(page, step, timeout)
      const fullPage = step.fullPage ?? !videoCapture
      let fallback: { reason: string; mode: "page-screenshot" } | undefined
      const fileName = typeof step.name === "string" && step.name.length > 0 ? `screenshot-${sanitizeScreenshotName(step.name)}.png` : "screenshot.png"
      const screenshot = await writeScreenshot(fileName, async (path) => {
        if (frameTarget) {
          try {
            await frameTarget.frame.locator("html").first().screenshot({ path, timeout, style: services.screenshotStyle })
          } catch (error) {
            fallback = { reason: error instanceof Error ? error.message : String(error), mode: "page-screenshot" }
            await page.screenshot({ path, fullPage, style: services.screenshotStyle })
          }
        } else {
          await page.screenshot({ path, fullPage, style: services.screenshotStyle })
        }
      })
      return {
        ...(readiness ? { readiness } : {}),
        ...(frameTarget ? { target: { mode: frameTarget.mode as "frame-selector" | "frame-url", ...(frameTarget.selector ? { selector: frameTarget.selector } : {}), ...(frameTarget.urlFragment ? { urlFragment: frameTarget.urlFragment } : {}), ...(frameTarget.frame.url() ? { frameUrl: frameTarget.frame.url() } : {}) } } : {}),
        ...(fallback ? { screenshotFallback: fallback } : {}),
        screenshot: screenshot.path,
        screenshotIsDefault: screenshot.isDefault,
      }
    }
    case "capture":
      return {}
    case "annotate":
      await executeBrowserAnnotation(page, step, timeout)
      return {}
    case "blockRequests":
      await requireBlocker().block(step.patterns ?? [], { resourceTypes: step.resourceTypes, scope: step.scope })
      return {}
    case "unblockRequests":
      await requireBlocker().unblock(step.patterns)
      return {}
    case "callTool":
      throw new Error("wordpress.browser-actions callTool requires the host-tool execution bridge, which is not available in this browser step executor")
  }

  throw new Error(`wordpress.browser-actions step kind is not supported: ${step.kind}`)
}

async function screenshotFrameTarget(page: Page, step: BrowserInteractionStep, timeout: number): Promise<BrowserPaintedReadinessTarget | null> {
  if (typeof step.frameSelector === "string" && step.frameSelector.trim().length > 0) {
    const selector = step.frameSelector.trim()
    const locator = page.locator(selector).first()
    await locator.waitFor({ state: "attached", timeout })
    const handle = await locator.elementHandle({ timeout })
    const frame = await handle?.contentFrame()
    if (!frame) {
      throw new Error(`wordpress.browser-actions screenshot could not resolve iframe: ${selector}`)
    }
    return { mode: "frame-selector", frame, selector }
  }

  if (typeof step.frameUrl === "string" && step.frameUrl.trim().length > 0) {
    const urlFragment = step.frameUrl.trim()
    const deadline = Date.now() + timeout
    while (Date.now() <= deadline) {
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame() && candidate.url().includes(urlFragment))
      if (frame) {
        return { mode: "frame-url", frame, urlFragment }
      }
      await page.waitForTimeout(100)
    }
    throw new Error(`wordpress.browser-actions screenshot could not resolve iframe URL fragment: ${urlFragment}`)
  }

  return null
}

const presentedPointer = new WeakMap<Page, BrowserPointerPoint>()

async function preparePresentedTarget(page: Page, locator: Locator, presentation: BrowserPresentation | undefined, timeout: number, recordPointer?: (point: BrowserPointerPoint) => void): Promise<void> {
  if (!presentation && !recordPointer) return
  await locator.scrollIntoViewIfNeeded({ timeout })
  const box = await locator.boundingBox({ timeout })
  if (!box) return
  const viewport = page.viewportSize()
  const point = {
    x: (Math.max(0, box.x) + Math.min(viewport?.width ?? Infinity, box.x + box.width)) / 2,
    y: (Math.max(0, box.y) + Math.min(viewport?.height ?? Infinity, box.y + box.height)) / 2,
  }
  recordPointer?.(point)
  if (!presentation) return
  const start = presentedPointer.get(page) ?? { x: 0, y: 0 }
  const duration = Math.max(0, presentation.motion?.moveDurationMs ?? 0)
  const began = performance.now()
  let progress = 0
  do {
    if (duration > 0) await page.waitForTimeout(16)
    progress = duration ? Math.min(1, (performance.now() - began) / duration) : 1
    const eased = presentation.motion?.easing === "ease-in-out" ? progress * progress * (3 - 2 * progress) : progress
    await page.mouse.move(start.x + (point.x - start.x) * eased, start.y + (point.y - start.y) * eased)
  } while (progress < 1)
  presentedPointer.set(page, point)
}

async function browserStepWaitFor(page: Page, step: BrowserInteractionStep, locator: Locator | undefined, timeout: number): Promise<BrowserStepOutcome> {
  if (locator) {
    await locator.waitFor({ timeout })
    return {}
  }
  const waitFor: string = typeof step.waitFor === "string" ? step.waitFor : "load"
  if (isPaintedReadinessWait(waitFor)) {
    return { readiness: await waitForPaintedReadiness(page, waitFor, timeout) }
  }
  if (waitFor === "domcontentloaded" || waitFor === "load" || waitFor === "networkidle") {
    await page.waitForLoadState(waitFor)
    return {}
  }
  if (waitFor === "duration") {
    await page.waitForTimeout(durationStringMs(step.duration))
    return {}
  }
  throw new Error(`wordpress.browser-actions waitFor supports an element target, domcontentloaded, load, networkidle, duration, selector:<sel>, painted, frame-painted:<iframe-selector>, frame-url-painted:<url-fragment>: ${waitFor}`)
}

function isPaintedReadinessWait(waitFor: unknown): waitFor is BrowserPaintedReadinessWait {
  return waitFor === "painted" || (typeof waitFor === "string" && (waitFor.startsWith("frame-painted:") || waitFor.startsWith("frame-url-painted:")))
}

async function waitForPaintedReadiness(page: Page, waitFor: BrowserPaintedReadinessWait, timeout: number): Promise<BrowserPaintedReadinessSummary> {
  const startedAt = Date.now()
  const target = await paintedReadinessTarget(page, waitFor, timeout)
  const result = await target.frame.waitForFunction(() => {
    const visible = Array.from(document.body?.querySelectorAll("*") ?? [])
      .map((element) => {
        const rect = element.getBoundingClientRect()
        const computed = window.getComputedStyle(element)
        if (rect.width <= 0 || rect.height <= 0 || computed.display === "none" || computed.visibility === "hidden" || computed.opacity === "0") {
          return null
        }
        const text = (element.textContent || "").replace(/\s+/g, " ").trim()
        const hasPaintedBox = computed.backgroundColor !== "rgba(0, 0, 0, 0)" || computed.backgroundImage !== "none" || Number.parseFloat(computed.borderTopWidth || "0") > 0 || Number.parseFloat(computed.borderRightWidth || "0") > 0 || Number.parseFloat(computed.borderBottomWidth || "0") > 0 || Number.parseFloat(computed.borderLeftWidth || "0") > 0
        return { textLength: text.length, hasPaintedBox }
      })
      .filter((entry): entry is { textLength: number; hasPaintedBox: boolean } => Boolean(entry))
    const visibleElementCount = visible.length
    const textLength = visible.reduce((total, entry) => total + entry.textLength, 0)
    const paintedBoxCount = visible.filter((entry) => entry.hasPaintedBox).length
    if (visibleElementCount === 0 || (textLength === 0 && paintedBoxCount === 0)) {
      return false
    }
    return { visibleElementCount, textLength }
  }, undefined, { timeout })
  const summary = await result.jsonValue() as { visibleElementCount: number; textLength: number }
  await withBrowserCommandLiveness({
    command: "wordpress.browser-actions",
    phase: "painted-readiness-stabilization",
    operation: target.frame.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    policy: { wallTimeoutMs: browserCommandLivenessPolicy().readinessStabilizationTimeoutMs, idleTimeoutMs: 0 },
  })
  return {
    mode: target.mode,
    ...(target.selector ? { selector: target.selector } : {}),
    ...(target.urlFragment ? { urlFragment: target.urlFragment } : {}),
    ready: true,
    waitedMs: Math.max(0, Date.now() - startedAt),
    visibleElementCount: summary.visibleElementCount,
    textLength: summary.textLength,
    ...(target.frame.url() ? { frameUrl: target.frame.url() } : {}),
  }
}

async function paintedReadinessTarget(page: Page, waitFor: BrowserPaintedReadinessWait, timeout: number): Promise<BrowserPaintedReadinessTarget> {
  if (waitFor === "painted") {
    return { mode: "page", frame: page }
  }
  if (waitFor.startsWith("frame-painted:")) {
    const selector = waitFor.slice("frame-painted:".length).trim()
    if (!selector) {
      throw new Error("wordpress.browser-actions frame-painted wait requires an iframe selector")
    }
    const locator = page.locator(selector).first()
    await locator.waitFor({ state: "attached", timeout })
    const handle = await locator.elementHandle({ timeout })
    const frame = await handle?.contentFrame()
    if (!frame) {
      throw new Error(`wordpress.browser-actions frame-painted wait could not resolve iframe: ${selector}`)
    }
    return { mode: "frame-selector", frame, selector }
  }
  if (waitFor.startsWith("frame-url-painted:")) {
    const urlFragment = waitFor.slice("frame-url-painted:".length).trim()
    if (!urlFragment) {
      throw new Error("wordpress.browser-actions frame-url-painted wait requires a URL fragment")
    }
    const deadline = Date.now() + timeout
    while (Date.now() <= deadline) {
      const frame = page.frames().find((candidate) => candidate !== page.mainFrame() && candidate.url().includes(urlFragment))
      if (frame) {
        return { mode: "frame-url", frame, urlFragment }
      }
      await page.waitForTimeout(100)
    }
    throw new Error(`wordpress.browser-actions frame-url-painted wait could not resolve iframe URL fragment: ${urlFragment}`)
  }
  throw new Error(`Unsupported painted readiness wait: ${waitFor}`)
}

async function browserExpectState(locator: Locator, state: string, timeout: number): Promise<boolean> {
  try {
    switch (state) {
      case "visible":
      case "hidden":
      case "attached":
      case "detached":
        await locator.waitFor({ state, timeout })
        return true
      case "enabled":
        await locator.waitFor({ state: "visible", timeout })
        return await locator.isEnabled()
      case "disabled":
        await locator.waitFor({ state: "visible", timeout })
        return await locator.isDisabled()
      case "checked":
        await locator.waitFor({ state: "visible", timeout })
        return await locator.isChecked()
      case "unchecked":
        await locator.waitFor({ state: "visible", timeout })
        return !(await locator.isChecked())
      case "editable":
        await locator.waitFor({ state: "visible", timeout })
        return await locator.isEditable()
      default:
        return false
    }
  } catch (error) {
    if (isStrictTargetError(error)) throw error
    return false
  }
}

function browserStepTargetRecord({ selector, role, name, label, exact, nth }: BrowserInteractionStep) {
  return { selector, role, name, label, exact, nth }
}

export function browserStepRecord(
  index: number,
  step: BrowserInteractionStep,
  status: BrowserStepRecord["status"],
  startedAt: string,
  startedAtMs: number,
  finalUrl: string,
  outcome: BrowserStepOutcome,
): BrowserStepRecord {
  return {
    index,
    kind: step.kind,
    status,
    startedAt,
    finishedAt: now(),
    durationMs: Math.max(0, Date.now() - startedAtMs),
    ...(typeof step.url === "string" ? { url: step.url } : {}),
    ...browserStepTargetRecord(step),
    ...(typeof step.text === "string" ? { text: step.text } : {}),
    ...(typeof step.key === "string" ? { key: step.key } : {}),
    ...(typeof step.waitFor === "string" ? { waitFor: step.waitFor } : {}),
    ...(typeof step.fullPage === "boolean" ? { fullPage: step.fullPage } : {}),
    ...(typeof step.duration === "string" ? { duration: step.duration } : {}),
    ...(typeof step.marker === "string" ? { marker: step.marker } : {}),
    ...(outcome.assertion ? { assertion: outcome.assertion } : {}),
    ...(outcome.evaluate ? { evaluate: outcome.evaluate } : {}),
    ...(outcome.readiness ? { readiness: outcome.readiness } : {}),
    ...(outcome.target ? { target: outcome.target } : {}),
    ...(outcome.screenshot ? { screenshot: outcome.screenshot } : {}),
    ...(outcome.screenshotFallback ? { screenshotFallback: outcome.screenshotFallback } : {}),
    ...(outcome.verifierResult ? { verifierResult: outcome.verifierResult } : {}),
    finalUrl,
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.editorMutation ? { editorMutation: outcome.editorMutation } : {}),
  }
}

export function browserAssertionsSummary(records: BrowserStepRecord[]) {
  const results = records
    .map((record) => record.assertion)
    .filter((assertion): assertion is BrowserStepAssertion => assertion !== undefined)
  const passed = results.filter((assertion) => assertion.passed).length
  const failed = results.filter((assertion) => !assertion.passed).length
  const advisoryFailed = results.filter((assertion) => !assertion.passed && assertion.advisory).length
  return {
    total: results.length,
    passed,
    failed,
    advisoryFailed,
    fatalFailed: failed - advisoryFailed,
    results,
  }
}

function resolveBrowserActionUrl(pathOrUrl: string, baseUrl: string): string {
  try {
    return new URL(pathOrUrl).toString()
  } catch {
    return new URL(pathOrUrl, baseUrl).toString()
  }
}
