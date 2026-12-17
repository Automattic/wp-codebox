import { isIP } from "node:net"
import type { BrowserPreviewNetworkPolicy } from "./browser-preview-routing.js"

const MAX_HOSTS_PER_ACT = 16
const MAX_HOSTS_PER_SESSION = 64
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export interface BrowserSessionScopeExtensionOptions {
  /** Exact hostnames to add to the session's top-level navigation scope. */
  navigateHosts?: readonly string[]
  /** Exact hostnames to add to the session's network allow list. */
  allowHosts?: readonly string[]
}

export interface BrowserSessionHostAddition {
  host: string
  kind: "navigate" | "allow"
  /** Matches the act's one-based sequence, including refused acts. */
  act_index: number
}

/** Stage both lists so a refused act leaves the live sets unchanged. */
export function planBrowserSessionScopeExtension(
  policy: BrowserPreviewNetworkPolicy,
  options: BrowserSessionScopeExtensionOptions,
  priorCount: number,
  actIndex: number,
): { added: BrowserSessionHostAddition[]; policy: BrowserPreviewNetworkPolicy } | { kind: string; message: string } {
  if (options.navigateHosts === undefined && options.allowHosts === undefined) return { added: [], policy }
  const proposed = { ...policy, navigateHosts: new Set(policy.navigateHosts), allowHosts: new Set(policy.allowHosts) }
  const added: BrowserSessionHostAddition[] = []
  for (const [kind, hosts, target] of [
    ["navigate", options.navigateHosts, proposed.navigateHosts],
    ["allow", options.allowHosts, proposed.allowHosts],
  ] as const) {
    if (hosts === undefined) continue
    const flag = `${kind}-host`
    if (!Array.isArray(hosts)) return { kind: flag, message: `${flag} additions must be an array of exact hostnames` }
    for (const input of hosts) {
      const host = exactHostname(input)
      if (!host) return { kind: flag, message: `${flag} requires an exact hostname (no wildcard, IP address, or port)` }
      if (target.has(host)) continue
      if (added.length >= MAX_HOSTS_PER_ACT) return { kind: flag, message: `browser-session accepts at most ${MAX_HOSTS_PER_ACT} host additions per act` }
      if (priorCount + added.length >= MAX_HOSTS_PER_SESSION) return { kind: flag, message: `browser-session accepts at most ${MAX_HOSTS_PER_SESSION} host additions over the session lifetime` }
      target.add(host)
      added.push({ host, kind, act_index: actIndex })
    }
  }
  return { added, policy: added.length ? proposed : policy }
}

function exactHostname(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined
  const host = input.trim().toLowerCase()
  const name = host.replace(/\.$/, "")
  if (name.length > 253 || !name.split(".").every((label) => HOST_LABEL.test(label))) return undefined
  // URL parsing also canonicalizes shorthand, decimal and hexadecimal IPv4 literals.
  try {
    const parsed = new URL(`http://${host}`)
    if (parsed.hostname === host && !isIP(parsed.hostname)) return host
  } catch {
    // Not a usable hostname.
  }
  return undefined
}
