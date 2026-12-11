import type { BrowserInteractionTarget } from "@automattic/wp-codebox-core"
import type { Locator, Page } from "playwright"

export function browserTargetLocator(page: Page, target: BrowserInteractionTarget, text?: string): Locator | undefined {
  const locator = target.role !== undefined
    ? page.getByRole(target.role as Parameters<Page["getByRole"]>[0], { name: target.name, exact: target.exact })
    : target.label !== undefined
      ? page.getByLabel(target.label, { exact: target.exact })
      : target.selector ? page.locator(target.selector) : text ? page.getByText(text) : undefined
  return target.nth === undefined ? locator : locator?.nth(target.nth)
}

export function isStrictTargetError(error: unknown): error is Error {
  return error instanceof Error && error.message.includes("strict mode violation:")
}

export async function withBrowserTargetDiagnostics<T>(locator: Locator | Locator[] | undefined, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (!locator || !isStrictTargetError(error)) throw error
    // Query Playwright's own accessibility tree so names (including
    // aria-labelledby and implicit roles) use the same semantics as getByRole.
    const summaries = await Promise.all((Array.isArray(locator) ? locator : [locator]).map(browserTargetMatchSummary))
    const details = summaries.filter(Boolean).join("\n")
    if (!details) throw error
    throw new Error(`strict mode violation: use nth to select a match:\n${details}\n${error.message}`, { cause: error })
  }
}

async function browserTargetMatchSummary(locator: Locator): Promise<string | undefined> {
  const count = await locator.count().catch(() => 0)
  if (count < 2) return
  const matches = await Promise.all(Array.from({ length: Math.min(count, 10) }, async (_, index) => {
    const nodes = await locator.nth(index).ariaSnapshotJSON({ depth: 1, timeout: 200 }).catch(() => undefined)
    const node = Array.isArray(nodes) ? nodes[0] : undefined
    return `nth: ${index}, role: ${node?.role ?? "(none)"}, name: ${JSON.stringify(String(node?.name ?? "").slice(0, 120))}`
  }))
  return `${count} matches for ${locator}:\n${matches.join("\n")}${count > matches.length ? "\n…" : ""}`
}
