import type { Page } from "playwright"

interface NetworkSessionInfo { session: { send(method: "Network.setCacheDisabled" | "Network.clearBrowserCache", params?: { cacheDisabled: boolean }): Promise<unknown> } }
interface LocalNetworkManager {
  _sessions?: Map<unknown, NetworkSessionInfo>
  _updateProtocolRequestInterceptionForSession?: (info: NetworkSessionInfo, initial?: boolean) => Promise<void>
}

/**
 * Keeps Chromium's HTTP cache on while requests are routed. Playwright turns the
 * cache off for any page with a route, so every repeat load downloads each asset
 * again and measures slower than a real browser. Chromium itself supports both:
 * requests that reach the network stack are still intercepted, including cache
 * revalidations.
 *
 * Playwright has no public option for this, and a separate CDP session cannot undo
 * it because the cache stays off while any session disables it. This reaches the
 * page's own sessions in local Playwright 1.65.2. Returns undefined when that
 * internal is unavailable, leaving the cache off.
 *
 * Fresh cached responses load without a request, so routes never see them. Call
 * the returned function to empty the cache when a new route must catch them.
 */
export async function keepBrowserHttpCache(page: Page): Promise<(() => Promise<void>) | undefined> {
  const local = page as Page & { _connection?: { toImpl?: (page: Page) => { delegate?: { _networkManager?: LocalNetworkManager } } | undefined } }
  const manager = local._connection?.toImpl?.(page)?.delegate?._networkManager
  const update = manager?._updateProtocolRequestInterceptionForSession
  if (!manager || typeof update !== "function" || !(manager._sessions instanceof Map)) return undefined
  const enable = (info: NetworkSessionInfo) => info.session.send("Network.setCacheDisabled", { cacheDisabled: false })
  // Covers sessions added later (cross-origin frames) and interception being toggled.
  manager._updateProtocolRequestInterceptionForSession = async (info, initial) => {
    await update.call(manager, info, initial)
    await enable(info)
  }
  const sessions = manager._sessions
  await Promise.all([...sessions.values()].map(enable))
  return async () => { await sessions.values().next().value?.session.send("Network.clearBrowserCache") }
}
