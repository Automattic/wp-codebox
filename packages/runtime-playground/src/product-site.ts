import { mkdir, stat, writeFile } from "node:fs/promises"
import { basename, isAbsolute, join, relative, resolve } from "node:path"
import { DEFAULT_WORDPRESS_VERSION, type HostToolDefinition, type JsonObject, type MountSpec, type RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import type { Browser, BrowserContext } from "playwright"
import { browserStorageStateFromWordPressAuthCookies, wordpressFixtureUserStorageStatePhpCode } from "./browser-auth-storage-state.js"
import { launchChromiumBrowser } from "./browser-capture-session.js"
import { bootstrapPhpCode } from "./php-bootstrap.js"
import { startPlaygroundCliServer } from "./playground-cli-runner.js"
import type { PlaygroundCliServer } from "./preview-server.js"

export const PRODUCT_SITE_SCHEMA = "wp-codebox/product-site/v1" as const
export const PRODUCT_PAGE_VIEW_SCHEMA = "wp-codebox/product-page-view/v1" as const
/** Canonical client tool id shared with the sandbox `product_page_view` declaration. */
export const PRODUCT_PAGE_VIEW_TOOL = "client/product_page_view" as const
/** Screenshots are staged under this artifact-relative directory so uploads can find them. */
export const PRODUCT_SITE_SCREENSHOT_DIRECTORY = "product-site/screenshots" as const

const MAX_PATH_CHARS = 2048
const MAX_TEXT_CHARS = 12_000
const MAX_OUTLINE_ENTRIES = 80
const MAX_INTERACTIVE_ENTRIES = 80
const MAX_LABEL_CHARS = 160
const MAX_SCREENSHOTS = 50
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024
const NAVIGATION_TIMEOUT_MS = 30_000
const VIEWPORT = { width: 1280, height: 800 }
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
}

export interface ProductPageInteractiveElement {
  kind: "link" | "button" | "field"
  label: string
  href?: string
  type?: string
}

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
  const allowed = new Set(["schema", "blueprint", "plugins", "start_url", "login_role", "wp"])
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
  return {
    schema: PRODUCT_SITE_SCHEMA,
    blueprint: (value.blueprint as Record<string, unknown> | undefined) ?? {},
    plugins,
    start_url: startUrl,
    ...(loginRole ? { login_role: loginRole } : {}),
    ...(typeof value.wp === "string" ? { wp: value.wp } : {}),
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
  private browser?: Promise<Browser>
  private context?: Promise<BrowserContext>
  private readonly staged: string[] = []
  private closed = false
  private queue: Promise<unknown> = Promise.resolve()

  constructor(readonly spec: ProductSiteSpec, private readonly runtimeSpec: RuntimeCreateSpec, private readonly server: PlaygroundCliServer, private readonly options: ProductSiteStartOptions) {
    this.baseUrl = server.serverUrl.replace(/\/+$/, "")
  }

  viewPage(path: string): Promise<ProductPageView> {
    // One page at a time keeps screenshot numbering and the shared context deterministic.
    const run = this.queue.then(() => this.view(path))
    this.queue = run.catch(() => undefined)
    return run
  }

  screenshots(): string[] {
    return [...this.staged]
  }

  hostTool(): HostToolDefinition {
    return {
      name: PRODUCT_PAGE_VIEW_TOOL,
      description: "Load a page of the running product site (GET only) and return its title, visible text, outline, interactive elements, and a screenshot artifact path.",
      parameters: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false },
      outputSchema: { type: "object", required: ["schema", "path", "title", "text"] },
      policy: { capability: "product-site.read", risk: "read", permissions: ["product-site:get"] },
      // Only php_bridge tools may be invoked from sandbox PHP through post_message_to_js.
      runtime: { php_bridge: true, side_effect_boundary: "wp-codebox-product-site" },
      handler: async (input) => await this.viewPage(isRecord(input) ? input.path as string : "") as unknown as JsonObject,
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.queue.catch(() => undefined)
    const browser = await this.browser?.catch(() => undefined)
    await browser?.close().catch(() => undefined)
    await this.server[Symbol.asyncDispose]()
  }

  private async view(rawPath: string): Promise<ProductPageView> {
    if (this.closed) throw new Error("The product site has been torn down.")
    const path = normalizeProductSitePath(rawPath)
    const context = await this.browserContext()
    const page = await context.newPage()
    try {
      const response = await page.goto(`${this.baseUrl}${path}`, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS })
      // tsx/esbuild keepNames wraps nested functions in __name(); define it in the page.
      await page.evaluate("globalThis.__name ??= (value) => value")
      const snapshot = await page.evaluate(extractPageSnapshot, { maxText: MAX_TEXT_CHARS, maxOutline: MAX_OUTLINE_ENTRIES, maxInteractive: MAX_INTERACTIVE_ENTRIES, maxLabel: MAX_LABEL_CHARS }) as PageSnapshot
      const view: ProductPageView = {
        schema: PRODUCT_PAGE_VIEW_SCHEMA,
        path: sitePath(page.url(), this.baseUrl) ?? path,
        status: response?.status() ?? null,
        title: snapshot.title,
        text: snapshot.text,
        text_truncated: snapshot.textTruncated,
        outline: snapshot.outline,
        interactive: snapshot.interactive.map((element) => {
          if (element.kind !== "link" || !element.href) return element
          const href = sitePath(element.href, this.baseUrl)
          return href ? { ...element, href } : { kind: element.kind, label: element.label, href: "external" }
        }),
        ...(this.spec.login_role ? { logged_in_role: this.spec.login_role } : {}),
      }
      try {
        Object.assign(view, { screenshot: await this.stageScreenshot(await page.screenshot({ type: "png", fullPage: false })) })
      } catch (error) {
        view.screenshot_error = error instanceof Error ? error.message : String(error)
      }
      return view
    } finally {
      await page.close().catch(() => undefined)
    }
  }

  private async stageScreenshot(bytes: Buffer): Promise<NonNullable<ProductPageView["screenshot"]>> {
    if (this.staged.length >= MAX_SCREENSHOTS) throw new Error(`Screenshot limit of ${MAX_SCREENSHOTS} reached for this run.`)
    if (bytes.length > MAX_SCREENSHOT_BYTES) throw new Error("Screenshot exceeds the artifact size limit.")
    const artifactPath = `${PRODUCT_SITE_SCREENSHOT_DIRECTORY}/page-${String(this.staged.length + 1).padStart(3, "0")}.png`
    const absolutePath = join(this.options.artifactsDirectory, artifactPath)
    await mkdir(join(this.options.artifactsDirectory, PRODUCT_SITE_SCREENSHOT_DIRECTORY), { recursive: true })
    await writeFile(absolutePath, bytes)
    this.staged.push(artifactPath)
    return { artifact_path: artifactPath, bytes: (await stat(absolutePath)).size, content_type: "image/png" }
  }

  private browserContext(): Promise<BrowserContext> {
    this.context ??= (async () => {
      this.browser ??= (this.options.launchBrowser ?? launchChromiumBrowser)()
      const browser = await this.browser
      const context = await browser.newContext({ viewport: VIEWPORT, javaScriptEnabled: true, acceptDownloads: false })
      const origin = new URL(this.baseUrl).origin
      // Read-only boundary: GET/HEAD to the product site only. Form posts,
      // REST writes, and requests to any other origin never leave the browser.
      await context.route("**/*", async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        const local = url.origin === origin || url.protocol === "data:" || url.protocol === "blob:"
        if (!local || !["GET", "HEAD"].includes(request.method())) return route.abort("blockedbyclient")
        return route.continue()
      })
      if (this.spec.login_role) await context.addCookies(await this.loginCookies(this.spec.login_role))
      return context
    })()
    return this.context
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

interface PageSnapshot {
  title: string
  text: string
  textTruncated: boolean
  outline: Array<{ level: number; text: string }>
  interactive: ProductPageInteractiveElement[]
}

/** Runs in the page. Must stay self-contained so Playwright can serialize it. */
function extractPageSnapshot(limits: { maxText: number; maxOutline: number; maxInteractive: number; maxLabel: number }): PageSnapshot {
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
  const interactive: ProductPageInteractiveElement[] = []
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

function sitePath(url: string, baseUrl: string): string | undefined {
  try {
    const parsed = new URL(url)
    const base = new URL(baseUrl)
    if (parsed.origin !== base.origin) return undefined
    return `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
