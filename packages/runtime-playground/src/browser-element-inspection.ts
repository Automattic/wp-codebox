import type { Locator } from "playwright"

export interface BrowserElementInspection {
  element: string
  /** Position in the element's own document, in CSS pixels. */
  rect: { x: number; y: number; width: number; height: number }
  /** Share of the element inside its viewport, 0 to 1. */
  in_viewport: number
  /** Its own opacity times every ancestor's: what it is painted at. */
  opacity: number
  /**
   * What a pointer would meet across the part in view. `covered` is the share that belongs to another element, and
   * `by` names those, largest first. Elements with `pointer-events: none` are never met, so they are not reported.
   */
  hit_test: { points: number; covered: number; by: Array<{ element: string; share: number }> }
  /** The element and the ancestors that can affect painting order, innermost first. */
  stacking: Array<{ element: string; position: string; z_index: string; opacity: string }>
  styles: Record<string, string>
}

/** Describes where an element is and what is on top of it. Reads only: fixed code, no caller script. */
export async function inspectBrowserElement(locator: Locator, timeout: number): Promise<BrowserElementInspection> {
  await locator.waitFor({ state: "attached", timeout })
  return locator.evaluate((target: Element): BrowserElementInspection => {
    const round = (value: number) => Math.round(value * 100) / 100
    const describe = (element: Element) => {
      const classes = [...element.classList].slice(0, 3).map((name) => `.${name}`).join("")
      const role = element.getAttribute("role")
      const label = element.getAttribute("aria-label")
      return `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${classes}${role ? `[role=${role}]` : ""}${label ? `[aria-label=${label}]` : ""}`.slice(0, 160)
    }
    // Through shadow roots, so a component's host counts as an ancestor.
    const parent = (element: Element): Element | null => element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null
    const lineage: Element[] = []
    for (let element: Element | null = target; element; element = parent(element)) lineage.push(element)
    const box = target.getBoundingClientRect()
    const left = Math.max(box.left, 0)
    const top = Math.max(box.top, 0)
    const width = Math.max(Math.min(box.right, innerWidth) - left, 0)
    const height = Math.max(Math.min(box.bottom, innerHeight) - top, 0)
    const met = new Map<Element, number>()
    let points = 0
    const grid = 20
    for (let column = 0; column < grid && width > 0 && height > 0; column += 1) {
      for (let row = 0; row < grid; row += 1) {
        const x = left + ((column + 0.5) * width) / grid
        const y = top + ((row + 0.5) * height) / grid
        let hit = document.elementFromPoint(x, y)
        while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y)
        if (!hit) continue
        points += 1
        let inside = false
        for (let element: Element | null = hit; element; element = parent(element)) if (element === target) inside = true
        // Between the children of an element without a box of its own, a point meets an ancestor: that is a gap.
        if (!inside && !lineage.includes(hit)) met.set(hit, (met.get(hit) ?? 0) + 1)
      }
    }
    const covered = [...met.values()].reduce((sum, count) => sum + count, 0)
    const style = getComputedStyle(target)
    const names = ["display", "visibility", "color", "background-color", "font-family", "font-size", "font-weight", "line-height", "overflow", "pointer-events", "transform"]
    return {
      element: describe(target),
      rect: { x: round(box.left), y: round(box.top), width: round(box.width), height: round(box.height) },
      in_viewport: box.width * box.height > 0 ? round((width * height) / (box.width * box.height)) : 0,
      opacity: round(lineage.reduce((value, element) => value * Number(getComputedStyle(element).opacity), 1)),
      hit_test: {
        points,
        covered: points ? round(covered / points) : 0,
        by: [...met].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([element, count]) => ({ element: describe(element), share: round(count / points) })),
      },
      stacking: lineage.filter((element) => {
        const { position, zIndex, opacity, transform, isolation } = getComputedStyle(element)
        return element === target || position !== "static" || zIndex !== "auto" || opacity !== "1" || transform !== "none" || isolation === "isolate"
      }).slice(0, 12).map((element) => {
        const { position, zIndex, opacity } = getComputedStyle(element)
        return { element: describe(element), position, z_index: zIndex, opacity }
      }),
      styles: Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).slice(0, 200)])),
    }
  }, undefined, { timeout })
}
