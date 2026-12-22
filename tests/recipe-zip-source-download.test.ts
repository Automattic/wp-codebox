import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import { recipeRedirectSource, recipeSource } from "../packages/cli/src/recipe-sources.js"
import {
  ALLOWED_DOWNLOAD_HOSTS_ENV,
  MAX_DOWNLOAD_BYTES_ENV,
  MAX_EXTRACTED_FILES_ENV,
  MAX_SOURCE_DOWNLOAD_ATTEMPTS,
  MAX_SOURCE_RETRY_DELAY_MS,
  SOURCE_CACHE_DIR_ENV,
  SOURCE_RETRY_DELAY_MS_ENV,
  sourceRetryDelayMs,
} from "../packages/cli/src/source-policy.js"
import { prepareZipSource } from "../packages/cli/src/zip-source.js"
import { withTempDir } from "../scripts/test-kit.js"

const execFileAsync = promisify(execFile)
const WPORG_URL = "https://downloads.wordpress.org/plugin/example.zip"
const RELEASE_URL = "https://github.com/example/example/releases/download/v1.0.0/example.zip"
const LATEST_URL = "https://github.com/example/example/releases/latest/download/example.zip"
const ASSET_HOST = "release-assets.example.test"
const SIGNED_URL = `https://${ASSET_HOST}/example.zip?sig=top-secret`

const environmentNames = [ALLOWED_DOWNLOAD_HOSTS_ENV, MAX_DOWNLOAD_BYTES_ENV, MAX_EXTRACTED_FILES_ENV, SOURCE_CACHE_DIR_ENV, SOURCE_RETRY_DELAY_MS_ENV]
const originalEnvironment = new Map(environmentNames.map((name) => [name, process.env[name]]))
const originalFetch = globalThis.fetch

type Step = () => Response | Promise<Response>
let requests: string[] = []

function resetEnvironment(): void {
  for (const name of environmentNames) delete process.env[name]
  process.env[ALLOWED_DOWNLOAD_HOSTS_ENV] = `downloads.wordpress.org,github.com,${ASSET_HOST}`
  process.env[SOURCE_RETRY_DELAY_MS_ENV] = "1"
}

/** Serve the steps in order, repeating the last one. */
function stubFetch(...steps: Step[]): void {
  requests = []
  globalThis.fetch = async (input) => {
    requests.push(String(input))
    return steps[Math.min(requests.length, steps.length) - 1]()
  }
}

/** Response cannot be constructed with a final URL or a status above 599. */
function reply(status: number, body: BodyInit | null = "body", options: { url?: string; headers?: Record<string, string> } = {}): Step {
  return () => {
    const response = new Response(body, { headers: options.headers })
    Object.defineProperties(response, {
      status: { value: status },
      ok: { value: status >= 200 && status < 300 },
      url: { value: options.url ?? "" },
    })
    return response
  }
}

async function prepare(url: string, sha256?: string): Promise<string> {
  const prepared = await prepareZipSource(recipeSource(url, sha256), "example", recipeRedirectSource)
  try {
    assert.match(await readFile(join(prepared.extractDirectory, "example/example.php"), "utf8"), /Plugin Name: Example/)
    return prepared.digest
  } finally {
    await rm(prepared.root, { recursive: true, force: true })
  }
}

async function failure(url: string, sha256?: string): Promise<string> {
  try {
    await prepare(url, sha256)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error(`Expected ${url} to fail`)
}

try {
  await withTempDir("wp-codebox-zip-source-download-", async (directory) => {
    await mkdir(join(directory, "example"))
    await writeFile(join(directory, "example/example.php"), "<?php\n/* Plugin Name: Example */\n")
    await writeFile(join(directory, "example/readme.txt"), "Example\n")
    await execFileAsync("zip", ["-q", "-r", "example.zip", "example"], { cwd: directory })
    const zip = await readFile(join(directory, "example.zip"))
    const digest = createHash("sha256").update(zip).digest("hex")
    let cacheCount = 0
    const useCache = (): string => {
      const cache = join(directory, `cache-${cacheCount += 1}`)
      process.env[SOURCE_CACHE_DIR_ENV] = cache
      return cache
    }

    const tests: Record<string, () => Promise<void>> = {
      async "retries transient statuses from the original URL"() {
        for (const status of [502, 429, 618]) {
          stubFetch(reply(status, "body", { url: SIGNED_URL }), reply(200, zip, { url: SIGNED_URL }))
          assert.equal(await prepare(RELEASE_URL), digest)
          assert.deepEqual(requests, [RELEASE_URL, RELEASE_URL])
        }
      },
      async "stops at the attempt limit without leaking the signed URL"() {
        stubFetch(reply(502, "body", { url: SIGNED_URL }))
        assert.equal(await failure(RELEASE_URL), `Failed to download recipe source ${RELEASE_URL}: HTTP 502 (after ${MAX_SOURCE_DOWNLOAD_ATTEMPTS} attempts, final host ${ASSET_HOST})`)
        assert.equal(requests.length, MAX_SOURCE_DOWNLOAD_ATTEMPTS)
      },
      async "does not retry permanent statuses"() {
        for (const status of [404, 403, 410]) {
          stubFetch(reply(status))
          assert.equal(await failure(WPORG_URL), `Failed to download recipe source ${WPORG_URL}: HTTP ${status} (after 1 attempt, final host downloads.wordpress.org)`)
          assert.equal(requests.length, 1)
        }
      },
      async "retries network errors, including while reading the body"() {
        const refuse: Step = () => { throw new TypeError(`fetch failed for ${SIGNED_URL}`, { cause: { code: "ECONNRESET" } }) }
        const truncated: Step = () => reply(200, new ReadableStream({ start: (controller) => controller.error(new TypeError("terminated")) }))()
        stubFetch(refuse, truncated, reply(200, zip))
        assert.equal(await prepare(WPORG_URL), digest)
        assert.equal(requests.length, 3)

        stubFetch(refuse)
        const message = await failure(WPORG_URL)
        assert.match(message, /network error: fetch failed .*\(ECONNRESET\) \(after 4 attempts, final host downloads\.wordpress\.org\)$/)
        assert.doesNotMatch(message, /top-secret/)
      },
      async "does not retry policy violations"() {
        stubFetch(reply(200, zip))
        assert.match(await failure(WPORG_URL, "0".repeat(64)), /sha256 mismatch/)
        assert.equal(requests.length, 1)

        for (const status of [200, 502]) {
          stubFetch(reply(status, zip, { url: "https://blocked.example.test/example.zip?sig=top-secret" }))
          assert.equal(await failure(WPORG_URL), "Recipe source redirected to a host that is not allowed: blocked.example.test")
          assert.equal(requests.length, 1)
        }

        stubFetch(reply(200, zip, { url: `https://${ASSET_HOST}/page?sig=top-secret` }))
        assert.equal(await failure(WPORG_URL), `Recipe source redirected to a URL that does not identify a zip archive: https://${ASSET_HOST}/page`)
        assert.equal(requests.length, 1)

        process.env[MAX_DOWNLOAD_BYTES_ENV] = "10"
        for (const headers of [{}, { "content-length": String(zip.length) }]) {
          stubFetch(reply(200, zip, { headers }))
          assert.match(await failure(WPORG_URL), /exceeds 10 bytes/)
          assert.equal(requests.length, 1)
        }
      },
      async "computes capped backoff and honors Retry-After"() {
        const now = Date.parse("2030-01-01T00:00:00Z")
        process.env[SOURCE_RETRY_DELAY_MS_ENV] = "100"
        assert.deepEqual([1, 2, 3].map((attempt) => sourceRetryDelayMs(attempt)), [100, 200, 400])
        assert.equal(sourceRetryDelayMs(1, "5", now), 5000)
        assert.equal(sourceRetryDelayMs(1, "Tue, 01 Jan 2030 00:00:07 GMT", now), 7000)
        assert.equal(sourceRetryDelayMs(1, "3600", now), MAX_SOURCE_RETRY_DELAY_MS)
        for (const ignored of ["0", "nonsense", "Mon, 31 Dec 2029 00:00:00 GMT"]) assert.equal(sourceRetryDelayMs(1, ignored, now), 100)

        process.env[SOURCE_RETRY_DELAY_MS_ENV] = "1"
        stubFetch(reply(503, "body", { headers: { "retry-after": "1" } }), reply(200, zip))
        const startedAt = performance.now()
        await prepare(WPORG_URL)
        assert.ok(performance.now() - startedAt >= 950)
      },
      async "serves pinned and immutable release sources from the cache"() {
        for (const [url, sha256] of [[WPORG_URL, digest], [RELEASE_URL, undefined]] as const) {
          useCache()
          stubFetch(reply(200, zip, { url: SIGNED_URL }))
          await prepare(url, sha256)
          stubFetch(reply(500))
          assert.equal(await prepare(url, sha256), digest)
          assert.equal(requests.length, 0)
        }
      },
      async "does not cache mutable URLs, or anything when unset"() {
        const cache = useCache()
        for (const url of [WPORG_URL, LATEST_URL, "https://downloads.wordpress.org/releases/download/v1/example.zip"]) {
          stubFetch(reply(200, zip))
          await prepare(url)
          await prepare(url)
          assert.equal(requests.length, 2)
        }
        await assert.rejects(readdir(cache), { code: "ENOENT" })

        delete process.env[SOURCE_CACHE_DIR_ENV]
        stubFetch(reply(200, zip))
        await prepare(RELEASE_URL)
        await prepare(RELEASE_URL)
        assert.equal(requests.length, 2)
      },
      async "downloads corrupt entries again and repairs them"() {
        const cache = useCache()
        for (const [url, sha256] of [[WPORG_URL, digest], [RELEASE_URL, undefined]] as const) {
          stubFetch(reply(200, zip))
          await prepare(url, sha256)
          for (const kind of ["archives", "entries"]) {
            for (const name of await readdir(join(cache, kind))) await writeFile(join(cache, kind, name), "corrupt")
            stubFetch(reply(200, zip))
            assert.equal(await prepare(url, sha256), digest)
            assert.equal(await prepare(url, sha256), digest)
            assert.equal(requests.length, 1)
          }
        }
      },
      async "applies current policy to cached sources"() {
        useCache()
        const redirected = reply(200, zip, { url: SIGNED_URL })
        stubFetch(redirected)
        await prepare(RELEASE_URL, digest)

        process.env[MAX_EXTRACTED_FILES_ENV] = "1"
        assert.match(await failure(RELEASE_URL, digest), /too many entries/)
        assert.equal(requests.length, 1)
        delete process.env[MAX_EXTRACTED_FILES_ENV]

        process.env[MAX_DOWNLOAD_BYTES_ENV] = "10"
        assert.match(await failure(RELEASE_URL, digest), /exceeds 10 bytes/)
        delete process.env[MAX_DOWNLOAD_BYTES_ENV]

        process.env[ALLOWED_DOWNLOAD_HOSTS_ENV] = "github.com"
        assert.match(await failure(RELEASE_URL, digest), /host that is not allowed/)
      },
      async "does not cache a response that is not a usable zip"() {
        const cache = useCache()
        stubFetch(reply(200, "<html>not a zip</html>"), reply(200, zip))
        await failure(RELEASE_URL)
        await assert.rejects(readdir(cache), { code: "ENOENT" })
        assert.equal(await prepare(RELEASE_URL), digest)
      },
      async "supports concurrent writers and an unusable cache directory"() {
        const cache = useCache()
        stubFetch(reply(200, zip))
        await Promise.all(Array.from({ length: 8 }, () => prepare(RELEASE_URL)))
        assert.deepEqual(await readdir(join(cache, "archives")), [`${digest}.zip`])
        assert.equal((await readdir(join(cache, "entries"))).length, 1)

        process.env[SOURCE_CACHE_DIR_ENV] = join(directory, "example.zip")
        const originalWarn = console.warn
        const warnings: string[] = []
        console.warn = (message: string) => { warnings.push(message) }
        try {
          assert.equal(await prepare(RELEASE_URL), digest)
        } finally {
          console.warn = originalWarn
        }
        assert.match(warnings.join("\n"), /source-cache-write-failed/)
      },
    }

    for (const [name, run] of Object.entries(tests)) {
      resetEnvironment()
      await run()
      console.log(`ok - ${name}`)
    }
  })
} finally {
  globalThis.fetch = originalFetch
  for (const [name, value] of originalEnvironment) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

console.log("recipe zip source download ok")
