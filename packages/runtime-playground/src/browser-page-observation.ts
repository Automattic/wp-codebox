import type { Page } from "playwright"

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
  // tsx/esbuild keepNames wraps nested functions in __name(); define it in the page.
  await page.evaluate("globalThis.__name ??= (value) => value")
  const snapshot = await page.evaluate(extractPageSnapshot, BROWSER_PAGE_OBSERVATION_LIMITS) as RawPageSnapshot
  return {
    title: snapshot.title,
    text: snapshot.text,
    text_truncated: snapshot.textTruncated,
    outline: snapshot.outline,
    interactive: snapshot.interactive.map((element) => {
      if (element.kind !== "link" || !element.href) return element
      const href = browserSitePath(element.href, baseUrl)
      return href ? { ...element, href } : { kind: element.kind, label: element.label, href: "external" }
    }),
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
function extractPageSnapshot(limits: { maxText: number; maxOutline: number; maxInteractive: number; maxLabel: number }): RawPageSnapshot {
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
  const interactive: BrowserPageInteractiveElement[] = []
  for (const element of Array.from(document.querySelectorAll("a[href], button, [role='button'], input:not([type='hidden']), select, textarea"))) {
    if (interactive.length >= limits.maxInteractive) break
    if (!visible(element)) continue
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute("type") ?? "").toLowerCase()
    if (tag === "a") {
      const label = labelFor(element)
      if (label) interactive.push({ kind: "link", label, href: (element as HTMLAnchorElement).href })
    } else if (tag === "button" || element.getAttribute("role") === "button" || ["submit", "button", "reset", "image"].includes(type)) {
      const label = labelFor(element)
      if (label) interactive.push({ kind: "button", label })
    } else {
      interactive.push({ kind: "field", label: labelFor(element) || "(unlabelled)", type: tag === "input" ? type || "text" : tag })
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
