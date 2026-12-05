// Validates the optional `product_site` workflow input. An empty value keeps the
// run unchanged; a declared site is booted read-only beside the agent runtime.
const MAX_PRODUCT_SITE_BYTES = 64 * 1024
const ROLE_PATTERN = /^[a-z0-9_-]{1,64}$/
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/
const ALLOWED_FIELDS = new Set(["blueprint", "plugins", "start_url", "login_role", "wp"])

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function workspaceRelativePath(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a non-empty workspace-relative path.`)
  const path = value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
  if (!path || path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${field} must be a workspace-relative path without traversal.`)
  }
  return path
}

function siteRelativePath(value, field) {
  if (typeof value !== "string") throw new Error(`${field} must be a string.`)
  const path = value.trim() || "/"
  if (path.length > 2048 || /[\u0000-\u001f\u007f\\]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) {
    throw new Error(`${field} must be a site-relative path such as /about/.`)
  }
  return path.startsWith("/") ? path : `/${path}`
}

export function parseProductSiteInput(raw) {
  const text = typeof raw === "string" ? raw.trim() : ""
  if (!text) return undefined
  if (Buffer.byteLength(text) > MAX_PRODUCT_SITE_BYTES) throw new Error("PRODUCT_SITE exceeds 64 KiB.")
  return normalizeProductSiteRequest(JSON.parse(text))
}

export function normalizeProductSiteRequest(value) {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new Error("product_site must be a JSON object.")
  if (Object.keys(value).length === 0) return undefined
  const unknown = Object.keys(value).filter((key) => !ALLOWED_FIELDS.has(key))
  if (unknown.length) throw new Error(`product_site has unsupported fields: ${unknown.join(", ")}.`)
  if (value.blueprint !== undefined && !isRecord(value.blueprint)) throw new Error("product_site.blueprint must be a Playground blueprint object.")
  if (value.plugins !== undefined && !Array.isArray(value.plugins)) throw new Error("product_site.plugins must be an array.")
  const plugins = (value.plugins ?? []).map((entry, index) => {
    const field = `product_site.plugins[${index}]`
    if (typeof entry === "string") return workspaceRelativePath(entry, field)
    if (!isRecord(entry)) throw new Error(`${field} must be a path string or {path, slug, activate}.`)
    const extra = Object.keys(entry).filter((key) => !["path", "slug", "activate"].includes(key))
    if (extra.length) throw new Error(`${field} has unsupported fields: ${extra.join(", ")}.`)
    if (entry.slug !== undefined && (typeof entry.slug !== "string" || !SLUG_PATTERN.test(entry.slug))) throw new Error(`${field}.slug must be a plugin directory slug.`)
    if (entry.activate !== undefined && typeof entry.activate !== "boolean") throw new Error(`${field}.activate must be a boolean.`)
    return Object.fromEntries(Object.entries({ path: workspaceRelativePath(entry.path, `${field}.path`), slug: entry.slug, activate: entry.activate }).filter(([, item]) => item !== undefined))
  })
  if (value.login_role !== undefined && value.login_role !== "" && (typeof value.login_role !== "string" || !ROLE_PATTERN.test(value.login_role))) {
    throw new Error("product_site.login_role must be a WordPress role slug.")
  }
  if (value.wp !== undefined && (typeof value.wp !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(value.wp))) throw new Error("product_site.wp must be a WordPress version.")
  return Object.fromEntries(Object.entries({
    blueprint: value.blueprint ?? {},
    plugins,
    start_url: siteRelativePath(value.start_url ?? "/", "product_site.start_url"),
    login_role: value.login_role || undefined,
    wp: value.wp,
  }).filter(([, item]) => item !== undefined))
}
