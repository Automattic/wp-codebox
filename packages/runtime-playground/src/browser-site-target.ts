import type { RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import { argValue, strictBooleanArg } from "./commands.js"
import { browserPreviewTopology, type BrowserPreviewTopology } from "./browser-preview-routing.js"
import type { PlaygroundRunResponse } from "./playground-command-errors.js"
import type { PlaygroundCliServer, PlaygroundPreviewProxyDiagnostics } from "./preview-server.js"

/**
 * The site a browser command drives. Browser runners only need an origin, the
 * hosts routed to it, which authentication modes the site supports, and (when the
 * site runs inside a Codebox-owned runtime) a way to execute PHP. Playground
 * supplies one target; an existing WordPress site reached by URL supplies another.
 */
export type BrowserSiteTargetKind = "playground" | "existing-site"

export type BrowserSiteAuthMode = "wordpress-admin" | "wordpress-login" | "storage-state"

export type PlaygroundCommandRunner = (command: string, server: PlaygroundCliServer, options: { code: string } | { scriptPath: string }) => Promise<PlaygroundRunResponse>

export interface BrowserSiteTargetPhpCapability {
  server: PlaygroundCliServer
  runPlaygroundCommand?: PlaygroundCommandRunner
}

export interface BrowserSiteTarget {
  kind: BrowserSiteTargetKind
  /** Browser-visible base URL of the site. */
  origin: string
  /** Upstream origin behind a local preview proxy, when one exists. */
  upstreamOrigin?: string
  /** Extra hostnames routed to this site in addition to command route-host args. */
  routedHosts: string[]
  /** Whether the site is thrown away after the run. Existing sites never are. */
  disposable: boolean
  auth: { modes: BrowserSiteAuthMode[] }
  /** Present only when the target can run PHP inside the site. */
  php?: BrowserSiteTargetPhpCapability
  previewProxyDiagnostics?: PlaygroundPreviewProxyDiagnostics
}

export interface BrowserSiteTargetEvidence {
  kind: BrowserSiteTargetKind
  origin: string
  disposable: boolean
}

export const BROWSER_SITE_TARGET_UNSUPPORTED_CODE = "unsupported-on-target"

export class BrowserSiteTargetUnsupportedError extends Error {
  readonly code = BROWSER_SITE_TARGET_UNSUPPORTED_CODE
  readonly diagnostic: { code: typeof BROWSER_SITE_TARGET_UNSUPPORTED_CODE; command: string; capability: string; target: BrowserSiteTargetKind; message: string }

  constructor(command: string, capability: string, target: BrowserSiteTargetKind, message: string) {
    super(message)
    this.name = "BrowserSiteTargetUnsupportedError"
    this.diagnostic = { code: BROWSER_SITE_TARGET_UNSUPPORTED_CODE, command, capability, target, message }
  }

  toJSON(): { name: string; message: string; code: string; diagnostic: BrowserSiteTargetUnsupportedError["diagnostic"] } {
    return { name: this.name, message: this.message, code: this.code, diagnostic: this.diagnostic }
  }
}

export function playgroundBrowserSiteTarget(server: PlaygroundCliServer, runPlaygroundCommand?: PlaygroundCommandRunner): BrowserSiteTarget {
  return {
    kind: "playground",
    origin: server.serverUrl,
    ...(server.previewProxyDiagnostics?.targetOrigin ? { upstreamOrigin: server.previewProxyDiagnostics.targetOrigin } : {}),
    routedHosts: [],
    disposable: true,
    auth: { modes: ["wordpress-admin", "wordpress-login", "storage-state"] },
    php: { server, ...(runPlaygroundCommand ? { runPlaygroundCommand } : {}) },
    ...(server.previewProxyDiagnostics ? { previewProxyDiagnostics: server.previewProxyDiagnostics } : {}),
  }
}

export function existingSiteBrowserTarget(siteUrl: string): BrowserSiteTarget {
  let parsed: URL
  try {
    parsed = new URL(siteUrl)
  } catch {
    throw new Error(`site-url must be an absolute http(s) URL: ${siteUrl}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`site-url must be an absolute http(s) URL: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error("site-url must not embed credentials; use auth=wordpress-login with login-password-env or storage-state")
  }
  parsed.search = ""
  parsed.hash = ""
  if (!parsed.pathname.endsWith("/")) parsed.pathname = `${parsed.pathname}/`
  return {
    kind: "existing-site",
    origin: parsed.toString(),
    routedHosts: [],
    disposable: false,
    auth: { modes: ["wordpress-login", "storage-state"] },
  }
}

/** Returns the existing-site target selected by `site-url=<origin>`, if any. */
export function existingSiteBrowserTargetFromArgs(args: string[] | undefined): BrowserSiteTarget | undefined {
  const siteUrl = argValue(args ?? [], "site-url")?.trim()
  return siteUrl ? existingSiteBrowserTarget(siteUrl) : undefined
}

export function resolveBrowserSiteTarget(command: string, target: BrowserSiteTarget | undefined, server: PlaygroundCliServer | undefined, runPlaygroundCommand?: PlaygroundCommandRunner): BrowserSiteTarget {
  if (target) return target
  if (server) return playgroundBrowserSiteTarget(server, runPlaygroundCommand)
  throw new Error(`${command} requires a browser site target`)
}

export function browserSiteTargetTopology(target: BrowserSiteTarget, args: string[], runtimeSpec: RuntimeCreateSpec | undefined): BrowserPreviewTopology {
  const topologyArgs = target.routedHosts.length > 0 ? [`route-host=${target.routedHosts.join(",")}`, ...args] : args
  // Runtime preview and site-seed topology describe the Codebox-owned runtime, so
  // they never apply to an existing site.
  return browserPreviewTopology(topologyArgs, target.kind === "playground" ? runtimeSpec : undefined, target.origin, target.upstreamOrigin)
}

/** Evidence recorded in browser summaries. Playground summaries stay unchanged. */
export function browserSiteTargetEvidence(target: BrowserSiteTarget): BrowserSiteTargetEvidence | undefined {
  if (target.kind === "playground") return undefined
  return { kind: target.kind, origin: target.origin, disposable: target.disposable }
}

export function assertBrowserSiteTargetAuth(command: string, target: BrowserSiteTarget, mode: BrowserSiteAuthMode | undefined): void {
  if (!mode || target.auth.modes.includes(mode)) return
  throw new BrowserSiteTargetUnsupportedError(command, `auth=${mode}`, target.kind, mode === "wordpress-admin"
    ? `${command} auth=wordpress-admin mints cookies with PHP inside the runtime and is unsupported on target ${target.kind}; use auth=wordpress-login or storage-state`
    : `${command} auth=${mode} is unsupported on target ${target.kind}`)
}

/** Browser actions can change site state, so existing sites must opt in. */
export function assertBrowserSiteTargetMutationAllowed(command: string, target: BrowserSiteTarget, args: string[]): void {
  if (target.disposable || strictBooleanArg(args, "allow-mutation", false)) return
  throw new BrowserSiteTargetUnsupportedError(command, "mutation", target.kind, `${command} against an existing site requires allow-mutation=true because actions can change site state`)
}
