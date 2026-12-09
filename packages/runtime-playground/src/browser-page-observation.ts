import type { Frame, Page } from "playwright"

/**
 * Agent-friendly page observation shared by the `product_page_view` host tool
 * and interactive browser sessions: bounded visible text, heading outline, and
 * the interactive elements an agent can act on next.
 */
export const BROWSER_PAGE_OBSERVATION_LIMITS = {
  maxText: 12_000,
  maxOutline: 80,
  maxInteractive: 80,
  maxLabel: 160,
} as const

export interface BrowserPageInteractiveElement {
  kind: "link" | "button" | "field"
  label: string
  href?: string
  type?: string
  /** Selector for the embedding iframe, including any ancestor frame hops. */
  frame?: string
  /** Page-relative Playwright selector for this element (framed entries only). */
  selector?: string
}

export interface BrowserPageSnapshot {
  title: string
  text: string
  text_truncated: boolean
  outline: Array<{ level: number; text: string }>
  interactive: BrowserPageInteractiveElement[]
}

/**
 * Reads the current page. Links on the site origin are reported as site-relative
 * paths; links to any other origin are reported as `external` so the observation
 * never echoes third-party URLs.
 */
export async function observeBrowserPageSnapshot(page: Page, baseUrl: string): Promise<BrowserPageSnapshot> {
  const snapshot = await readFrameSnapshot(page.mainFrame(), BROWSER_PAGE_OBSERVATION_LIMITS)
  await appendChildFrameSnapshots(page.mainFrame(), snapshot)
  return {
    title: snapshot.title,
    text: snapshot.text,
    text_truncated: snapshot.textTruncated,
    outline: snapshot.outline,
    interactive: snapshot.interactive.map((element) => {
      if (element.kind !== "link" || !element.href) return element
      const href = browserSitePath(element.href, baseUrl)
      return { ...element, href: href ?? "external" }
    }),
  }
}

const MAX_FRAME_DEPTH = 2
const MAX_FRAME_VISITS = 16
const ENTER_FRAME = " >> internal:control=enter-frame >> "

type SnapshotLimits = { maxText: number; maxOutline: number; maxInteractive: number; maxLabel: number }

async function readFrameSnapshot(frame: Frame, limits: SnapshotLimits, frameSelector?: string): Promise<RawPageSnapshot> {
  // tsx/esbuild keepNames wraps nested functions in __name(); define it in each document.
  await frame.evaluate("globalThis.__name ??= (value) => value")
  return frame.evaluate(extractPageSnapshot, { ...limits, frameSelector, enterFrame: ENTER_FRAME })
}

async function appendChildFrameSnapshots(main: Frame, snapshot: RawPageSnapshot): Promise<void> {
  const limits = BROWSER_PAGE_OBSERVATION_LIMITS
  const queue = main.childFrames().slice(0, MAX_FRAME_VISITS).map((frame) => ({ frame, depth: 1, prefix: "" }))
  for (let i = 0; i < queue.length; i++) {
    if (snapshot.textTruncated && snapshot.interactive.length >= limits.maxInteractive && snapshot.outline.length >= limits.maxOutline) break
    const { frame, depth, prefix } = queue[i]!
    if (frame.isDetached()) continue
    // A child may navigate or disappear while we are inspecting it. Keep the main snapshot.
    const localSelector = await readFrameSelector(frame, limits.maxLabel).catch(() => undefined)
    if (!localSelector) continue
    const frameSelector = prefix + localSelector
    const separator = snapshot.text ? "\n\n" : ""
    const child = await readFrameSnapshot(frame, {
      maxText: Math.max(0, limits.maxText - snapshot.text.length - separator.length),
      maxOutline: limits.maxOutline - snapshot.outline.length,
      maxInteractive: limits.maxInteractive - snapshot.interactive.length,
      maxLabel: limits.maxLabel,
    }, frameSelector).catch(() => undefined)
    if (!child) continue
    if (child.text) snapshot.text += separator + child.text
    snapshot.textTruncated ||= child.textTruncated
    snapshot.outline.push(...child.outline)
    snapshot.interactive.push(...child.interactive)
    if (depth < MAX_FRAME_DEPTH && queue.length < MAX_FRAME_VISITS) {
      for (const nested of frame.childFrames().slice(0, MAX_FRAME_VISITS - queue.length)) {
        queue.push({ frame: nested, depth: depth + 1, prefix: frameSelector + ENTER_FRAME })
      }
    }
  }
}

async function readFrameSelector(frame: Frame, maxLabel: number): Promise<string | undefined> {
  const host = await frame.frameElement()
  try {
    return await host.evaluate((node, maxLabel) => {
      const element = node as Element
      const { width, height } = element.getBoundingClientRect()
      if (!width || !height || element.closest("[hidden], [aria-hidden='true']")) return undefined
      if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return undefined
      const tag = element.localName
      const document = element.ownerDocument
      for (const attribute of ["title", "name"]) {
        const value = element.getAttribute(attribute)
        if (!value?.trim() || value.length > maxLabel) continue
        const selector = `${tag}[${attribute}="${CSS.escape(value)}"]`
        const matches = document.querySelectorAll(selector)
        if (matches.length === 1 && matches[0] === element) return `css:light=${selector}`
      }
      // Match the light DOM queried here, so Playwright counts the same elements.
      const index = Array.from(document.querySelectorAll(tag)).indexOf(element)
      return index < 0 ? undefined : `css:light=${tag} >> nth=${index}`
    }, maxLabel)
  } finally {
    await host.dispose()
  }
}

/** Site-relative path for a URL on the site origin, or undefined for any other origin. */
export function browserSitePath(url: string, baseUrl: string): string | undefined {
  try {
    const parsed = new URL(url)
    const base = new URL(baseUrl)
    if (parsed.origin !== base.origin) return undefined
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return undefined
  }
}

interface RawPageSnapshot {
  title: string
  text: string
  textTruncated: boolean
  outline: Array<{ level: number; text: string }>
  interactive: BrowserPageInteractiveElement[]
}

/** Runs in the page. Must stay self-contained so Playwright can serialize it. */
function extractPageSnapshot(limits: SnapshotLimits & { frameSelector?: string; enterFrame: string }): RawPageSnapshot {
  const clean = (value: string | null | undefined, max = limits.maxLabel) => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max)
  const visible = (element: Element) => {
    const html = element as HTMLElement
    if (html.hidden || html.closest("[aria-hidden='true']")) return false
    const style = window.getComputedStyle(html)
    return style.display !== "none" && style.visibility !== "hidden" && html.getClientRects().length > 0
  }
  const rawText = (document.body?.innerText ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
  const outline = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6"))
    .filter(visible)
    .map((heading) => ({ level: Number(heading.tagName.slice(1)), text: clean(heading.textContent) }))
    .filter((entry) => entry.text)
    .slice(0, limits.maxOutline)
  const labelFor = (element: Element) => {
    const html = element as HTMLInputElement
    const labelled = html.labels && html.labels.length > 0 ? Array.from(html.labels).map((label) => label.textContent).join(" ") : ""
    const describedBy = html.getAttribute("aria-labelledby")
    const ariaText = describedBy ? describedBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ") : ""
    return clean(html.getAttribute("aria-label") || ariaText || labelled || html.getAttribute("placeholder") || html.getAttribute("title") || html.getAttribute("name") || (element.textContent ?? "") || html.value)
  }
  const selectorFor = (element: Element, tag: string) => {
    for (const attribute of ["id", "name"]) {
      const value = element.getAttribute(attribute)
      if (!value || value.length > limits.maxLabel) continue
      const selector = `${tag}[${attribute}="${CSS.escape(value)}"]`
      if (document.querySelectorAll(selector).length === 1) return `css:light=${selector}`
    }
    return `css:light=${tag} >> nth=${Array.from(document.querySelectorAll(tag)).indexOf(element)}`
  }
  const interactive: BrowserPageInteractiveElement[] = []
  for (const element of Array.from(document.querySelectorAll("a[href], button, [role='button'], input:not([type='hidden']), select, textarea"))) {
    if (interactive.length >= limits.maxInteractive) break
    if (!visible(element)) continue
    const frame = limits.frameSelector
    if (frame && (
      element.matches(":disabled") || element.closest("[aria-disabled='true']") ||
      !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )) continue
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute("type") ?? "").toLowerCase()
    const label = labelFor(element)
    const target = frame ? { frame, selector: frame + limits.enterFrame + selectorFor(element, tag) } : {}
    if (tag === "a") {
      if (label) interactive.push({ kind: "link", label, href: (element as HTMLAnchorElement).href, ...target })
    } else if (tag === "button" || element.getAttribute("role") === "button" || ["submit", "button", "reset", "image"].includes(type)) {
      if (label) interactive.push({ kind: "button", label, ...target })
    } else {
      interactive.push({ kind: "field", label: label || "(unlabelled)", type: tag === "input" ? type || "text" : tag, ...target })
    }
  }
  return {
    title: clean(document.title, 300),
    text: rawText.slice(0, limits.maxText),
    textTruncated: rawText.length > limits.maxText,
    outline,
    interactive,
  }
}
