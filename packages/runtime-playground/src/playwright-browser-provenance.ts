import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

const packageRequire = createRequire(import.meta.url)

export interface PlaywrightBrowserProvenance {
  schema: "wp-codebox/playwright-browser-provenance/v1"
  playwrightVersion: string
  chromiumRevision: string
  chromiumVersion: string
  executablePath: string
  /** Browser channel launches use: "bundled" for Playwright's pinned Chromium, otherwise the WP_CODEBOX_BROWSER_CHANNEL value. */
  channel: string
  platform: NodeJS.Platform
  arch: string
  dependencyManifestSha256?: string
}

export interface PlaywrightBrowserReadiness {
  status: "ready" | "unavailable"
  reason?: string
}

/** Browser channel configured through WP_CODEBOX_BROWSER_CHANNEL, or undefined when the bundled Chromium is used. */
export function playwrightBrowserChannel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const channel = env.WP_CODEBOX_BROWSER_CHANNEL?.trim()
  return channel ? channel : undefined
}

/**
 * Chrome features disabled on every WP Codebox browser launch. Preview routing proxies declared
 * hosts over plain HTTP, and Chrome 158+ HTTPS-First balanced mode blocks those navigations
 * with net::ERR_BLOCKED_BY_CLIENT.
 */
export const PLAYWRIGHT_DISABLED_BROWSER_FEATURES = ["HttpsFirstBalancedModeAutoEnable"] as const

const DISABLE_FEATURES_PREFIX = "--disable-features="

/** Chromium launch args with the required disabled features merged into a single --disable-features switch. */
export function playwrightBrowserLaunchArgs(args: readonly string[] = []): string[] {
  const features: string[] = [...PLAYWRIGHT_DISABLED_BROWSER_FEATURES]
  const rest: string[] = []
  for (const arg of args) {
    if (arg.startsWith(DISABLE_FEATURES_PREFIX)) {
      for (const feature of arg.slice(DISABLE_FEATURES_PREFIX.length).split(",")) {
        const trimmed = feature.trim()
        if (trimmed && !features.includes(trimmed)) features.push(trimmed)
      }
    } else {
      rest.push(arg)
    }
  }
  return [...rest, `${DISABLE_FEATURES_PREFIX}${features.join(",")}`]
}

export async function playwrightBrowserProvenance(options: { channel?: string } = {}): Promise<PlaywrightBrowserProvenance> {
  const { chromium } = await import("playwright")
  const playwright = packageRequire("playwright/package.json") as { version: string }
  const browsers = JSON.parse(readFileSync(join(dirname(packageRequire.resolve("playwright-core")), "browsers.json"), "utf8")) as { browsers: Array<{ name: string; revision: string; browserVersion?: string }> }
  const chromiumManifest = browsers.browsers.find((browser) => browser.name === "chromium")
  if (!chromiumManifest?.browserVersion) throw new Error("Installed Playwright package has no Chromium browser provenance.")

  return {
    schema: "wp-codebox/playwright-browser-provenance/v1",
    playwrightVersion: playwright.version,
    chromiumRevision: chromiumManifest.revision,
    chromiumVersion: chromiumManifest.browserVersion,
    executablePath: chromium.executablePath(),
    channel: ("channel" in options ? options.channel : playwrightBrowserChannel()) || "bundled",
    platform: process.platform,
    arch: process.arch,
    dependencyManifestSha256: dependencyManifestSha256(),
  }
}

export async function assertPlaywrightBrowserReady(options: { channel?: string } = {}): Promise<PlaywrightBrowserProvenance> {
  const provenance = await playwrightBrowserProvenance(options)
  // A configured channel launches a host-installed browser; Playwright's launch error reports a missing channel browser.
  if (provenance.channel === "bundled" && !existsSync(provenance.executablePath)) {
    throw new Error(playwrightBrowserUnavailableReason(provenance))
  }
  return provenance
}

export async function playwrightBrowserReadiness(options: { executableExists?: (path: string) => boolean; signal?: AbortSignal; channel?: string; provenance?: () => Promise<PlaywrightBrowserProvenance> } = {}): Promise<PlaywrightBrowserReadiness> {
  throwIfAborted(options.signal)
  const provenance = await abortable(options.provenance?.() ?? playwrightBrowserProvenance("channel" in options ? { channel: options.channel } : {}), options.signal)
  throwIfAborted(options.signal)
  // Channel-configured hosts launch the channel browser, not the bundled Chromium, so discovery must not require it.
  if (provenance.channel !== "bundled") return { status: "ready" }
  if ((options.executableExists ?? existsSync)(provenance.executablePath)) return { status: "ready" }
  return { status: "unavailable", reason: playwrightBrowserUnavailableReason(provenance) }
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(new Error("Playwright browser readiness interrupted")) }
    signal.addEventListener("abort", abort, { once: true })
    void promise.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value) },
      (error) => { signal.removeEventListener("abort", abort); reject(error) },
    )
  })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Playwright browser readiness interrupted")
}

function playwrightBrowserUnavailableReason(provenance: PlaywrightBrowserProvenance): string {
  return `Required Playwright Chromium ${provenance.chromiumVersion} (revision ${provenance.chromiumRevision}) is unavailable. Install the browser owned by this WP Codebox package with: node ./node_modules/playwright/cli.js install chromium`
}

function dependencyManifestSha256(): string | undefined {
  try {
    const lockPath = packageRequire.resolve("../../../npm-shrinkwrap.json")
    return createHash("sha256").update(readFileSync(lockPath)).digest("hex")
  } catch {
    return undefined
  }
}
