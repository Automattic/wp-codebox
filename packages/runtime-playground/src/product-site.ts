import { basename, isAbsolute, join, relative, resolve } from "node:path"
import { DEFAULT_WORDPRESS_VERSION, type BrowserInteractionStep, type HostToolDefinition, type JsonObject, type MountSpec, type RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import type { Browser } from "playwright"
import { browserStorageStateFromWordPressAuthCookies, wordpressFixtureUserStorageStatePhpCode } from "./browser-auth-storage-state.js"
import type { BrowserPageInteractiveElement } from "./browser-page-observation.js"
import { browserSessionHostTool, openBrowserSession, type BrowserSession, type BrowserSessionActOptions, type BrowserSessionObservation } from "./browser-session.js"
import { playgroundBrowserSiteTarget } from "./browser-site-target.js"
import { bootstrapPhpCode } from "./php-bootstrap.js"
import { startPlaygroundCliServer } from "./playground-cli-runner.js"
import type { PlaygroundCliServer } from "./preview-server.js"

export const PRODUCT_SITE_SCHEMA = "wp-codebox/product-site/v1" as const
export const PRODUCT_PAGE_VIEW_SCHEMA = "wp-codebox/product-page-view/v1" as const
/** Canonical client tool id shared with the sandbox `product_page_view` declaration. */
export const PRODUCT_PAGE_VIEW_TOOL = "client/product_page_view" as const
/** Screenshots are staged under this artifact-relative directory so uploads can find them. */
export const PRODUCT_SITE_SCREENSHOT_DIRECTORY = "product-site/screenshots" as const
/** Browser session evidence (ledger, replayable steps, network policy) for the product site viewer. */
export const PRODUCT_SITE_SESSION_DIRECTORY = "product-site/session" as const

const MAX_PATH_CHARS = 2048
const MAX_SCREENSHOTS = 50
const NAVIGATION_TIMEOUT_MS = 30_000
/** The viewer lives for the agent turn; the runner closes it. These bounds only stop a leaked session. */
const PRODUCT_SITE_SESSION_TTL_MS = 6 * 60 * 60_000
const ROLE_PATTERN = /^[a-z0-9_-]{1,64}$/
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

export interface ProductSitePlugin {
  /** Host directory containing the plugin. Relative paths resolve against the caller's base directory. */
  path: string
  /** Directory name under wp-content/plugins. Defaults to the source directory name. */
  slug: string
  /** Activates the plugin through the blueprint. Defaults to true. */
  activate: boolean
}

export interface ProductSiteSpec {
  schema: typeof PRODUCT_SITE_SCHEMA
  /** Playground blueprint applied when the site boots. */
  blueprint: Record<string, unknown>
  plugins: ProductSitePlugin[]
  /** Site-relative path the agent should start from. */
  start_url: string
  /** Optional WordPress role for a logged-in view. No other credentials are ever provided. */
  login_role?: string
  wp?: string
  /**
   * Explicit grant for interactive verbs (click, press, hover, scroll, back,
   * forward, reload) in `product_page_view`. Read-only path views stay the
   * default; the viewer never gains mutation or evaluate either way.
   */
  interactive?: boolean
}

export type ProductPageInteractiveElement = BrowserPageInteractiveElement

export interface ProductPageView {
  schema: typeof PRODUCT_PAGE_VIEW_SCHEMA
  path: string
  status: number | null
  title: string
  text: string
  text_truncated: boolean
  outline: Array<{ level: number; text: string }>
  interactive: ProductPageInteractiveElement[]
  screenshot?: { artifact_path: string; bytes: number; content_type: "image/png" }
  screenshot_error?: string
  logged_in_role?: string
  console_errors?: BrowserSessionObservation["console_errors"]
  page_errors?: BrowserSessionObservation["page_errors"]
  failed_requests?: BrowserSessionObservation["failed_requests"]
  /** Interactive grant only: per-step results for the steps the agent ran. */
  steps?: BrowserSessionObservation["steps"]
  error?: string
}

export interface ProductSiteSession {
  readonly spec: ProductSiteSpec
  readonly baseUrl: string
  viewPage(path: string): Promise<ProductPageView>
  /** Artifact-relative paths of screenshots staged so far. */
  screenshots(): string[]
  hostTool(): HostToolDefinition
  close(): Promise<void>
}

export interface ProductSiteStartOptions {
  /** Agent-task artifact root. Screenshots are written below it at PRODUCT_SITE_SCREENSHOT_DIRECTORY. */
  artifactsDirectory: string
  startServer?: (spec: RuntimeCreateSpec, mounts: MountSpec[]) => Promise<PlaygroundCliServer>
  launchBrowser?: () => Promise<Browser>
}

/**
 * Validates a caller-supplied `product_site` request field. Returns undefined
 * when the field is absent or empty so runs without it behave exactly as before.
 */
export function normalizeProductSiteSpec(value: unknown, options: { baseDirectory?: string } = {}): ProductSiteSpec | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new Error("product_site must be an object.")
  if (Object.keys(value).length === 0) return undefined
  const allowed = new Set(["schema", "blueprint", "plugins", "start_url", "login_role", "wp", "interactive"])
  const unknown = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknown.length > 0) throw new Error(`product_site has unsupported fields: ${unknown.join(", ")}.`)
  if (value.schema !== undefined && value.schema !== PRODUCT_SITE_SCHEMA) throw new Error(`product_site.schema must be ${PRODUCT_SITE_SCHEMA}.`)
  if (value.blueprint !== undefined && !isRecord(value.blueprint)) throw new Error("product_site.blueprint must be a Playground blueprint object.")
  if (value.plugins !== undefined && !Array.isArray(value.plugins)) throw new Error("product_site.plugins must be an array.")
  const baseDirectory = resolve(options.baseDirectory ?? process.cwd())
  const plugins = ((value.plugins as unknown[] | undefined) ?? []).map((entry, index) => normalizeProductSitePlugin(entry, index, baseDirectory))
  const slugs = new Set<string>()
  for (const plugin of plugins) {
    if (slugs.has(plugin.slug)) throw new Error(`product_site.plugins declares ${plugin.slug} more than once.`)
    slugs.add(plugin.slug)
  }
  const startUrl = value.start_url === undefined ? "/" : normalizeProductSitePath(value.start_url, "product_site.start_url")
  let loginRole: string | undefined
  if (value.login_role !== undefined && value.login_role !== "") {
    if (typeof value.login_role !== "string" || !ROLE_PATTERN.test(value.login_role)) throw new Error("product_site.login_role must be a WordPress role slug.")
    loginRole = value.login_role
  }
  if (value.wp !== undefined && (typeof value.wp !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(value.wp))) throw new Error("product_site.wp must be a WordPress version.")
  if (value.interactive !== undefined && typeof value.interactive !== "boolean") throw new Error("product_site.interactive must be a boolean.")
  return {
    schema: PRODUCT_SITE_SCHEMA,
    blueprint: (value.blueprint as Record<string, unknown> | undefined) ?? {},
    plugins,
    start_url: startUrl,
    ...(loginRole ? { login_role: loginRole } : {}),
    ...(typeof value.wp === "string" ? { wp: value.wp } : {}),
    ...(value.interactive === true ? { interactive: true } : {}),
  }
}

function normalizeProductSitePlugin(entry: unknown, index: number, baseDirectory: string): ProductSitePlugin {
  const record = typeof entry === "string" ? { path: entry } : entry
  if (!isRecord(record) || typeof record.path !== "string" || !record.path.trim()) throw new Error(`product_site.plugins[${index}] must be a path string or an object with a path.`)
  const path = resolve(baseDirectory, record.path.trim())
  if (!isAbsolute(record.path.trim())) {
    const contained = relative(baseDirectory, path)
    if (contained.startsWith("..") || isAbsolute(contained)) throw new Error(`product_site.plugins[${index}].path must stay inside the caller workspace.`)
  }
  const slug = record.slug === undefined ? basename(path).toLowerCase() : record.slug
  if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) throw new Error(`product_site.plugins[${index}].slug must be a plugin directory slug.`)
  if (record.activate !== undefined && typeof record.activate !== "boolean") throw new Error(`product_site.plugins[${index}].activate must be a boolean.`)
  return { path, slug, activate: record.activate !== false }
}

/** Accepts site-relative GET paths only: no scheme, host, credentials, or traversal outside the site. */
export function normalizeProductSitePath(value: unknown, field = "path"): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`)
  const trimmed = value.trim()
  if (!trimmed) return "/"
  if (trimmed.length > MAX_PATH_CHARS) throw new Error(`${field} is too long.`)
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) throw new Error(`${field} contains unsupported characters.`)
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) throw new Error(`${field} must be a site-relative path, not a URL.`)
  const parsed = new URL(trimmed.startsWith("/") ? trimmed : `/${trimmed}`, "http://product-site.invalid")
  if (parsed.origin !== "http://product-site.invalid") throw new Error(`${field} must stay on the product site.`)
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

export function productSiteBlueprint(spec: ProductSiteSpec): Record<string, unknown> {
  const steps = Array.isArray(spec.blueprint.steps) ? [...spec.blueprint.steps as unknown[]] : []
  for (const plugin of spec.plugins) {
    if (plugin.activate) steps.push({ step: "activatePlugin", pluginPath: `/wordpress/wp-content/plugins/${plugin.slug}` })
  }
  return { ...spec.blueprint, steps }
}

export function productSiteRuntimeSpec(spec: ProductSiteSpec, artifactsDirectory: string): RuntimeCreateSpec {
  return {
    backend: "wordpress-playground",
    environment: { kind: "wordpress", version: spec.wp ?? DEFAULT_WORDPRESS_VERSION, blueprint: productSiteBlueprint(spec) },
    policy: { network: "deny", filesystem: "readonly-mounts", commands: [], secrets: "none", approvals: "never" },
    artifactsDirectory: join(artifactsDirectory, "product-site", "runtime"),
    metadata: { productSite: { schema: PRODUCT_SITE_SCHEMA, plugins: spec.plugins.map(({ slug, activate }) => ({ slug, activate })) } },
  }
}

/** Boots the product site and returns a session the agent can read but never mutate. */
export async function startProductSite(spec: ProductSiteSpec, options: ProductSiteStartOptions): Promise<ProductSiteSession> {
  const runtimeSpec = productSiteRuntimeSpec(spec, options.artifactsDirectory)
  const mounts: MountSpec[] = spec.plugins.map((plugin) => ({ type: "directory", source: plugin.path, target: `/wordpress/wp-content/plugins/${plugin.slug}`, mode: "readonly" }))
  const server = await (options.startServer ?? startPlaygroundCliServer)(runtimeSpec, mounts)
  return new PlaygroundProductSiteSession(spec, runtimeSpec, server, options)
}

class PlaygroundProductSiteSession implements ProductSiteSession {
  readonly baseUrl: string
  private session?: Promise<BrowserSession>
  private closed = false

  constructor(readonly spec: ProductSiteSpec, private readonly runtimeSpec: RuntimeCreateSpec, private readonly server: PlaygroundCliServer, private readonly options: ProductSiteStartOptions) {
    this.baseUrl = server.serverUrl.replace(/\/+$/, "")
  }

  async viewPage(path: string): Promise<ProductPageView> {
    return await this.view({ path })
  }

  screenshots(): string[] {
    return this.openedSession?.screenshots() ?? []
  }

  hostTool(): HostToolDefinition {
    const interactive = this.spec.interactive === true
    return browserSessionHostTool({ act: (steps, actOptions) => this.act(steps, actOptions) }, {
      name: PRODUCT_PAGE_VIEW_TOOL,
      description: interactive
        ? "Drive the running product site in a persistent read-only browser: view a site-relative path (GET only) and/or run a few interactive steps (click, press, hover, scroll, back, forward, reload, waitFor, screenshot), then return the title, visible text, outline, interactive elements, and a screenshot artifact path."
        : "Load a page of the running product site (GET only) and return its title, visible text, outline, interactive elements, and a screenshot artifact path.",
      interactive,
      normalizePath: (path) => normalizeProductSitePath(path),
      output: (observation) => this.pageView(observation, interactive) as unknown as JsonObject,
      throwOnStepError: true,
      policy: interactive
        ? { capability: "product-site.interact", risk: "read", permissions: ["product-site:get", "product-site:interact"] }
        : { capability: "product-site.read", risk: "read", permissions: ["product-site:get"] },
      // Only php_bridge tools may be invoked from sandbox PHP through post_message_to_js.
      runtime: { php_bridge: true, side_effect_boundary: "wp-codebox-product-site" },
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const session = await this.session?.catch(() => undefined)
    await session?.close().catch(() => undefined)
    await this.server[Symbol.asyncDispose]()
  }

  private openedSession?: BrowserSession

  private async view(input: { path: string }): Promise<ProductPageView> {
    const path = normalizeProductSitePath(input.path)
    const observation = await this.act([{ kind: "navigate", url: path, waitFor: "load", timeout: `${NAVIGATION_TIMEOUT_MS}ms` }], { screenshot: true })
    if (!observation.ok) throw new Error(observation.error ?? "The product site page could not be loaded.")
    return this.pageView(observation, false, path)
  }

  private async act(steps: BrowserInteractionStep[], actOptions: BrowserSessionActOptions = {}): Promise<BrowserSessionObservation> {
    if (this.closed) throw new Error("The product site has been torn down.")
    const session = await this.browserSession()
    return await session.act(steps, actOptions)
  }

  private pageView(observation: BrowserSessionObservation, interactive: boolean, requestedPath?: string): ProductPageView {
    return {
      schema: PRODUCT_PAGE_VIEW_SCHEMA,
      path: observation.path ?? requestedPath ?? "/",
      status: observation.status,
      title: observation.title,
      text: observation.text,
      text_truncated: observation.text_truncated,
      outline: observation.outline,
      interactive: observation.interactive,
      ...(observation.screenshot ? { screenshot: observation.screenshot } : {}),
      ...(observation.screenshot_error ? { screenshot_error: observation.screenshot_error } : {}),
      ...(this.spec.login_role ? { logged_in_role: this.spec.login_role } : {}),
      console_errors: observation.console_errors,
      page_errors: observation.page_errors,
      failed_requests: observation.failed_requests,
      ...(interactive ? { steps: observation.steps, ...(observation.error ? { error: observation.error } : {}) } : {}),
    }
  }

  private browserSession(): Promise<BrowserSession> {
    this.session ??= (async () => {
      const storageState = this.spec.login_role ? { cookies: await this.loginCookies(this.spec.login_role), origins: [] } : undefined
      const session = await openBrowserSession({
        target: playgroundBrowserSiteTarget(this.server),
        artifactsDirectory: this.options.artifactsDirectory,
        evidenceDirectory: PRODUCT_SITE_SESSION_DIRECTORY,
        screenshotDirectory: PRODUCT_SITE_SCREENSHOT_DIRECTORY,
        screenshotPrefix: "page",
        maxScreenshots: MAX_SCREENSHOTS,
        // Read-only boundary: GET/HEAD to the product site only. Form posts,
        // REST writes, and requests to any other origin never leave the browser.
        args: ["network-policy=block"],
        runtimeSpec: this.runtimeSpec,
        startUrl: false,
        interactive: this.spec.interactive === true,
        allowMutation: false,
        allowEvaluate: false,
        // The product site lives for the whole agent turn and is closed by the runner.
        idleTtlMs: PRODUCT_SITE_SESSION_TTL_MS,
        maxLifetimeMs: PRODUCT_SITE_SESSION_TTL_MS,
        stepTimeoutMs: NAVIGATION_TIMEOUT_MS,
        ...(storageState ? { storageState } : {}),
        ...(this.options.launchBrowser ? { launchBrowser: this.options.launchBrowser } : {}),
      })
      this.openedSession = session
      return session
    })()
    return this.session
  }

  private async loginCookies(role: string) {
    const code = wordpressFixtureUserStorageStatePhpCode({ browserUrls: [this.baseUrl], user: { username: `product_site_${role}`, role } })
    const response = await this.server.playground.run({ code: bootstrapPhpCode(this.runtimeSpec, code, []) })
    let envelope: unknown
    try {
      envelope = JSON.parse(response.text)
    } catch {
      throw new Error(`product_site.login_role ${role} could not be prepared.`)
    }
    const cookies = isRecord(envelope) && isRecord(envelope.storageState) && Array.isArray(envelope.storageState.cookies) ? envelope.storageState.cookies : []
    return browserStorageStateFromWordPressAuthCookies(cookies as Array<Record<string, unknown>>).cookies.map((cookie) => ({ ...cookie, sameSite: cookie.sameSite ?? "Lax" as const }))
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
