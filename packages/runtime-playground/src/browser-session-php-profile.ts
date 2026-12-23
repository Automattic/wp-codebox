import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { WORDPRESS_PHP_PROFILER_DATA, WORDPRESS_PHP_PROFILER_PLUGIN, wordpressPhpProfilerExpiry, wordpressPhpProfilerPlugin } from "./wordpress-php-profiler-plugin.js"

export const BROWSER_SESSION_PHP_PROFILE_SCHEMA = "wp-codebox/browser-session-php-profile/v1" as const

const INSTALL_INTERVAL_MS = 200
const LOOKUP_ATTEMPTS = 6
const LOOKUP_INTERVAL_MS = 50
const MAX_REQUESTS = 500
const MAX_RECORD_BYTES = 256 * 1024
const ID = /^[0-9a-f]{16}$/

export interface PhpProfileSource {
  /** `plugin:<slug>`, `theme:<slug>`, `mu-plugin:<name>`, `core`, `php`, or `other:<file>`. */
  source: string
  self_ms: number
  load_ms: number
  query_count: number
  query_ms: number
}

export interface PhpProfileCallback {
  kind: "hook" | "rest" | "block" | "load"
  source: string
  name: string
  /** Hook name, REST method and route, or block name. */
  hook: string
  calls: number
  /** Time excluding nested callbacks. */
  self_ms: number
  total_ms: number
  query_count: number
  query_ms: number
}

export interface PhpProfileRequest {
  id: string
  time: number
  method: string
  path: string
  ajax_action: string | null
  total_ms: number
  /** Before must-use plugins loaded. */
  boot_ms: number
  /** Outside every callback, endpoint, dynamic block, and plugin or theme load. */
  unattributed_ms: number
  peak_memory_bytes: number
  query_count: number
  query_ms: number
  queries_captured: boolean
  skipped_callbacks: number
  sources: PhpProfileSource[]
  callbacks: PhpProfileCallback[]
  queries: Array<{ source: string; name: string; sql: string; count: number; ms: number }>
  http: Array<{ method: string; host: string; path: string; ms: number; status: number | null; source: string }>
}

export interface PhpProfileSummary {
  total_ms: number
  query_count: number
  query_ms: number
  top_sources: Array<Pick<PhpProfileSource, "source" | "self_ms">>
  top_callbacks: Array<Pick<PhpProfileCallback, "source" | "name" | "hook" | "self_ms">>
}

/** `pattern` is an absolute must-use plugins directory; its last segment may be `*` for every directory in its parent. */
export function assertPhpProfileDirectory(pattern: string): void {
  if (!isAbsolute(pattern) || pattern.includes("\0")) throw new Error(`PHP profile directory must be an absolute path, got: ${pattern}`)
  if (dirname(pattern).includes("*") || (basename(pattern).includes("*") && basename(pattern) !== "*")) throw new Error(`PHP profile directory may use * only as its whole last segment, got: ${pattern}`)
}

/**
 * Keeps the profiler must-use plugin installed in the given directories for the life of a session. Directories may
 * appear later, since a session can create the site it profiles.
 */
export class BrowserSessionPhpProfile {
  private readonly installed = new Set<string>()
  private readonly errors = new Set<string>()
  private readonly plugin: string
  private readonly stopping = new AbortController()
  private polling?: Promise<void>

  constructor(private readonly patterns: readonly string[], maxLifetimeMs: number) {
    if (!patterns.length) throw new Error("browser-session php-profile capture requires a must-use plugins directory (--php-profile-dir)")
    patterns.forEach(assertPhpProfileDirectory)
    this.plugin = wordpressPhpProfilerPlugin(Math.ceil((Date.now() + maxLifetimeMs) / 1000) + 60)
  }

  async start(): Promise<void> {
    await this.install()
    this.polling = (async () => {
      while (!this.stopping.signal.aborted) {
        await delay(INSTALL_INTERVAL_MS, undefined, { signal: this.stopping.signal, ref: false }).catch(() => undefined)
        if (!this.stopping.signal.aborted) await this.install()
      }
    })()
  }

  /** A request's profile. PHP writes it after the response, so this waits briefly. */
  async summary(id: string | undefined): Promise<PhpProfileSummary | undefined> {
    if (!id || !ID.test(id)) return
    for (let attempt = 0; attempt < LOOKUP_ATTEMPTS; attempt++) {
      if (attempt) await delay(LOOKUP_INTERVAL_MS)
      for (const directory of this.installed) {
        const request = await readRequest(join(directory, WORDPRESS_PHP_PROFILER_DATA, `${id}.json`))
        if (request) return summarize(request)
      }
    }
  }

  /** Removes the plugin and its data, and returns every request it recorded, oldest first. */
  async finish(errors: string[]) {
    this.stopping.abort()
    await this.polling
    const requests: PhpProfileRequest[] = []
    for (const directory of this.installed) {
      const data = join(directory, WORDPRESS_PHP_PROFILER_DATA)
      await rm(join(directory, WORDPRESS_PHP_PROFILER_PLUGIN), { force: true }).catch((error: unknown) => this.errors.add(`could not remove the profiler from ${directory}: ${message(error)}`))
      for (const name of await readdir(data).catch(() => [] as string[])) {
        if (!name.endsWith(".json")) continue
        const request = await readRequest(join(data, name))
        if (request) requests.push(request)
      }
      await rm(data, { recursive: true, force: true }).catch((error: unknown) => this.errors.add(`could not remove ${data}: ${message(error)}`))
    }
    errors.push(...[...this.errors].map((error) => `php-profile: ${error}`))
    // Past the limit, the slowest requests are the ones worth keeping.
    const kept = [...requests].sort((a, b) => b.total_ms - a.total_ms).slice(0, MAX_REQUESTS).sort((a, b) => a.time - b.time)
    return { schema: BROWSER_SESSION_PHP_PROFILE_SCHEMA, installed: this.installed.size > 0, request_count: requests.length, truncated: kept.length < requests.length, requests: kept }
  }

  private async install(): Promise<void> {
    for (const directory of await this.directories()) {
      if (this.installed.has(directory)) continue
      const data = join(directory, WORDPRESS_PHP_PROFILER_DATA)
      try {
        // Creating the data directory claims this site: a second session fails here instead of sharing it.
        await mkdir(data).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST" || !await abandoned(directory)) throw error
          await rm(join(directory, WORDPRESS_PHP_PROFILER_PLUGIN), { force: true })
          await rm(data, { recursive: true, force: true })
          await mkdir(data)
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.errors.add(`could not install the profiler in ${directory}: ${message(error)}`)
        continue
      }
      this.installed.add(directory)
      await writeFile(join(directory, WORDPRESS_PHP_PROFILER_PLUGIN), this.plugin, { flag: "wx" }).catch((error: unknown) => this.errors.add(`could not install the profiler in ${directory}: ${message(error)}`))
    }
  }

  private async directories(): Promise<string[]> {
    const found: string[] = []
    for (const pattern of this.patterns) {
      if (basename(pattern) !== "*") {
        if ((await stat(pattern).catch(() => undefined))?.isDirectory()) found.push(pattern)
        continue
      }
      const parent = dirname(pattern)
      for (const entry of await readdir(parent, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) found.push(join(parent, entry.name))
    }
    return found
  }
}

/** True when a session that was killed left its profiler here and that profiler has expired. */
async function abandoned(directory: string): Promise<boolean> {
  const expiresAt = wordpressPhpProfilerExpiry(await readFile(join(directory, WORDPRESS_PHP_PROFILER_PLUGIN), "utf8").catch(() => ""))
  return expiresAt !== undefined && expiresAt * 1000 <= Date.now()
}

async function readRequest(file: string): Promise<PhpProfileRequest | undefined> {
  try {
    if ((await stat(file)).size > MAX_RECORD_BYTES) return
    const value = JSON.parse(await readFile(file, "utf8")) as PhpProfileRequest
    return ID.test(value.id) && Number.isFinite(value.total_ms) && [value.sources, value.callbacks, value.queries, value.http].every(Array.isArray) ? value : undefined
  } catch {
    return
  }
}

function summarize(request: PhpProfileRequest): PhpProfileSummary {
  return {
    total_ms: request.total_ms,
    query_count: request.query_count,
    query_ms: request.query_ms,
    top_sources: request.sources.slice(0, 3).map(({ source, self_ms }) => ({ source, self_ms })),
    top_callbacks: request.callbacks.slice(0, 3).map(({ source, name, hook, self_ms }) => ({ source, name, hook, self_ms })),
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
