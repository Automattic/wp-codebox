import { compileBrowserRequestBlockPattern, type BrowserInteractionRequestBlockScope, type BrowserInteractionStepKind } from "@automattic/wp-codebox-core"
import type { Page, Request, Route } from "playwright"

/** Most patterns active at once, across every scope. */
export const BROWSER_REQUEST_BLOCK_MAX_ACTIVE_PATTERNS = 100

/** Steps that replace the current document, ending a `navigate.block`. */
const NAVIGATION_STEP_KINDS: ReadonlySet<BrowserInteractionStepKind> = new Set(["navigate", "back", "forward", "reload"])
/** Steps that only wait on or read the page: they extend a `step`-scoped block over the step before them. */
const PASSIVE_STEP_KINDS: ReadonlySet<BrowserInteractionStepKind> = new Set(["pause", "waitFor", "expect", "screenshot"])
/** Steps that change blocking itself: they never consume a `step`-scoped block. */
const BLOCK_STEP_KINDS: ReadonlySet<BrowserInteractionStepKind> = new Set(["blockRequests", "unblockRequests"])

interface BrowserRequestBlockEntry {
  pattern: string
  matcher: RegExp
  resourceTypes?: ReadonlySet<string>
  /** `navigate` patterns last for that document; `step` patterns through the next step. */
  scope: BrowserInteractionRequestBlockScope | "navigate"
  /** `step` scope: true once the step it covers has started. */
  covered?: boolean
}

/** A pattern's lifetime count of requests it aborted. */
export interface BrowserRequestBlockCount {
  pattern: string
  blocked: number
}

/**
 * Request blocking for `blockRequests`, `unblockRequests`, and `navigate.block`.
 * Abort only: a matched request fails with `blockedbyclient`, never a mocked response.
 *
 * One page route holds every active pattern. Page routes run before context
 * routes, so a matched request is aborted before the session guard, request
 * rules, and preview routing see it; every other request falls back to them
 * unchanged. The route is installed while any pattern is active and removed
 * once none are, so a session that never blocks has no extra route.
 */
export class BrowserRequestBlocker {
  private entries: BrowserRequestBlockEntry[] = []
  private readonly blocked = new WeakMap<Request, string>()
  private readonly counts = new Map<string, number>()
  private installed = false
  private disposed = false

  /** Set when the page keeps its HTTP cache: cached copies would load without reaching the block route. */
  clearCache?: () => Promise<void>

  constructor(private readonly page: Page) {}

  /** The pattern that aborted a request, if any. */
  blockedPattern(request: Request): string | undefined {
    return this.blocked.get(request)
  }

  /** Active patterns, in the order they were added. */
  active(): Array<{ pattern: string; scope: BrowserRequestBlockEntry["scope"]; resourceTypes?: string[] }> {
    return this.entries.map(({ pattern, scope, resourceTypes }) => ({ pattern, scope, ...(resourceTypes ? { resourceTypes: [...resourceTypes] } : {}) }))
  }

  /** Requests each pattern has aborted, for patterns that aborted at least one. */
  countSummary(): BrowserRequestBlockCount[] {
    return [...this.counts].map(([pattern, blocked]) => ({ pattern, blocked }))
  }

  /**
   * Marks a step start. Pages make requests after the step that caused them
   * returns, so blocks end when the next step that moves on starts, not when a
   * step finishes:
   * - a navigation step (navigate, back, forward, reload) ends the previous
   *   `navigate.block`, which covers the document that navigation loaded;
   * - a `step`-scoped block covers the next step (block steps do not count)
   *   and the pause, waitFor, expect, and screenshot steps right after it, and ends
   *   when any other step starts.
   * Both also end with the act.
   */
  async beginStep(kind: BrowserInteractionStepKind): Promise<void> {
    if (BLOCK_STEP_KINDS.has(kind)) return
    const passive = PASSIVE_STEP_KINDS.has(kind)
    const navigation = NAVIGATION_STEP_KINDS.has(kind)
    await this.drop((entry) => (navigation && entry.scope === "navigate") || (!passive && entry.scope === "step" && entry.covered === true))
    for (const entry of this.entries) if (entry.scope === "step") entry.covered = true
  }

  /** Drops every pattern that does not have session scope (end of an act or script). */
  async endAct(): Promise<void> {
    await this.drop((entry) => entry.scope !== "session")
  }

  /** `blockRequests`: `step` scope (default) covers the next step; `session` lasts until unblocked. */
  async block(patterns: readonly string[], options: { resourceTypes?: readonly string[]; scope?: BrowserInteractionRequestBlockScope } = {}): Promise<void> {
    await this.add(patterns, options.scope ?? "step", options.resourceTypes)
  }

  /** `navigate.block`: active for the navigated document, until the next navigation step or the end of the act. */
  async blockForNavigation(patterns: readonly string[]): Promise<void> {
    await this.add(patterns, "navigate")
  }

  /** `unblockRequests`: removes the named patterns, or every pattern when none are named. Returns how many were removed. */
  async unblock(patterns?: readonly string[]): Promise<number> {
    const names = patterns ? new Set(patterns) : undefined
    return await this.drop((entry) => names === undefined || names.has(entry.pattern))
  }

  /** Removes every pattern and the route (session close). */
  async dispose(): Promise<void> {
    this.disposed = true
    this.entries = []
    await this.sync()
  }

  private async add(patterns: readonly string[], scope: BrowserRequestBlockEntry["scope"], resourceTypes?: readonly string[]): Promise<void> {
    if (this.disposed) throw new Error("request blocking is no longer available: the page is closed")
    const added: BrowserRequestBlockEntry[] = patterns.map((pattern) => ({ pattern, matcher: compileBrowserRequestBlockPattern(pattern), scope, ...(resourceTypes?.length ? { resourceTypes: new Set(resourceTypes) } : {}) }))
    // Re-blocking a pattern replaces it, so its newest scope and resource types win.
    const replaced = new Set(added.map((entry) => entry.pattern))
    const next = [...this.entries.filter((entry) => !replaced.has(entry.pattern)), ...added]
    if (next.length > BROWSER_REQUEST_BLOCK_MAX_ACTIVE_PATTERNS) throw new Error(`at most ${BROWSER_REQUEST_BLOCK_MAX_ACTIVE_PATTERNS} request block patterns may be active at once; unblock some first`)
    this.entries = next
    await this.sync()
    if (added.length > 0) await this.clearCache?.()
  }

  private async drop(predicate: (entry: BrowserRequestBlockEntry) => boolean): Promise<number> {
    const before = this.entries.length
    this.entries = this.entries.filter((entry) => !predicate(entry))
    const removed = before - this.entries.length
    if (removed > 0) await this.sync()
    return removed
  }

  private match(request: Request): BrowserRequestBlockEntry | undefined {
    const url = request.url()
    const type = request.resourceType()
    return this.entries.find((entry) => (!entry.resourceTypes || entry.resourceTypes.has(type)) && entry.matcher.test(url))
  }

  private readonly handler = async (route: Route): Promise<void> => {
    const request = route.request()
    const entry = this.match(request)
    if (!entry) {
      await route.fallback().catch(() => undefined)
      return
    }
    this.blocked.set(request, entry.pattern)
    this.counts.set(entry.pattern, (this.counts.get(entry.pattern) ?? 0) + 1)
    await route.abort("blockedbyclient").catch(() => undefined)
  }

  private async sync(): Promise<void> {
    if (this.entries.length > 0 && !this.installed) {
      if (this.page.isClosed()) return
      this.installed = true
      await this.page.route("**/*", this.handler)
    } else if (this.entries.length === 0 && this.installed) {
      this.installed = false
      if (!this.page.isClosed()) await this.page.unroute("**/*", this.handler).catch(() => undefined)
    }
  }
}
