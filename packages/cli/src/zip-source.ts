import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { executeManagedHostCommand } from "@automattic/wp-codebox-core"
import { readCachedSource, writeCachedSource, type SourceArchive } from "./source-cache.js"
import { allowedDownloadHosts, maxDownloadBytes, maxExtractedBytes, maxExtractedFiles, MAX_SOURCE_DOWNLOAD_ATTEMPTS, sourceRetryDelayMs } from "./source-policy.js"

export interface ZipSourceReference {
  type: string
  resolvedUrl: string
  host: string
  expectedSha256?: string
}

export interface PreparedZipSource {
  root: string
  zipPath: string
  extractDirectory: string
  digest: string
  plainTree: boolean
}

export type RedirectSourceResolver<TSource extends ZipSourceReference> = (source: TSource, finalSourceRef: string, headers?: Headers) => TSource

export async function prepareZipSource<TSource extends ZipSourceReference>(source: TSource, slug: string, redirectSource: RedirectSourceResolver<TSource>): Promise<PreparedZipSource> {
  const root = await mkdtemp(join(tmpdir(), `wp-codebox-source-${slug}-`))
  const zipPath = join(root, "source.zip")
  const extractDirectory = join(root, "extracted")
  await mkdir(extractDirectory, { recursive: true })
  const cached = await readCachedSource(source)
  const archive = cached ?? await downloadZipSource(source, redirectSource)
  await writeFile(zipPath, archive.buffer)
  await assertSafeZipEntries(zipPath)
  await executeManagedHostCommand({ command: "unzip", args: ["-q", zipPath, "-d", extractDirectory], cwd: root, allowedCwdRoots: [root], label: "extract recipe source zip" })
  const plainTree = await assertExtractedSourceBounds(extractDirectory)

  // Only archives that passed every check are worth reusing.
  if (!cached) {
    await writeCachedSource(source, archive)
  }

  return { root, zipPath, extractDirectory, digest: archive.digest, plainTree }
}

export async function prepareLocalZipSource(sourcePath: string, slug: string, expectedSha256?: string): Promise<PreparedZipSource> {
  const root = await mkdtemp(join(tmpdir(), `wp-codebox-source-${slug}-`))
  const zipPath = join(root, "source.zip")
  const extractDirectory = join(root, "extracted")
  try {
    const source = await lstat(sourcePath)
    if (source.isSymbolicLink() || !source.isFile()) {
      throw new Error(`Local ZIP recipe source must be a regular file: ${sourcePath}`)
    }
    const buffer = await readFile(sourcePath)
    const digest = createHash("sha256").update(buffer).digest("hex")
    if (expectedSha256 && digest !== expectedSha256.toLowerCase()) {
      throw new Error(`Recipe source sha256 mismatch for ${sourcePath}: expected ${expectedSha256.toLowerCase()}, got ${digest}`)
    }
    await writeFile(zipPath, buffer)
    await mkdir(extractDirectory, { recursive: true })
    await assertSafeZipEntries(zipPath)
    await executeManagedHostCommand({ command: "unzip", args: ["-q", zipPath, "-d", extractDirectory], cwd: root, allowedCwdRoots: [root], label: "extract recipe source zip" })
    const plainTree = await assertExtractedSourceBounds(extractDirectory)
    return { root, zipPath, extractDirectory, digest, plainTree }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

type DownloadAttempt =
  | { archive: SourceArchive }
  | { failure: string; host: string; retryable: boolean; retryAfter?: string | null }

async function downloadZipSource<TSource extends ZipSourceReference>(source: TSource, redirectSource: RedirectSourceResolver<TSource>): Promise<SourceArchive> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await attemptZipDownload(source, redirectSource)
    if ("archive" in result) {
      return result.archive
    }
    if (!result.retryable || attempt >= MAX_SOURCE_DOWNLOAD_ATTEMPTS) {
      throw new Error(`Failed to download recipe source ${source.resolvedUrl}: ${result.failure} (after ${attempt} ${attempt === 1 ? "attempt" : "attempts"}, final host ${result.host})`)
    }
    await delay(sourceRetryDelayMs(attempt, result.retryAfter))
  }
}

/** Returns HTTP and network failures; throws policy violations, which no retry can fix. */
async function attemptZipDownload<TSource extends ZipSourceReference>(source: TSource, redirectSource: RedirectSourceResolver<TSource>): Promise<DownloadAttempt> {
  let response: Response
  try {
    // Always start from the original URL so signed redirects are reissued.
    response = await fetch(source.resolvedUrl)
  } catch (error) {
    return { failure: networkFailure(error), host: source.host, retryable: true }
  }

  let buffer: Buffer
  let finalHost = response.url ? new URL(response.url).hostname : source.host
  try {
    if (!allowedDownloadHosts().includes(finalHost)) {
      throw new Error(`Recipe source redirected to a host that is not allowed: ${finalHost}`)
    }
    if (!response.ok || !response.body) {
      return { failure: `HTTP ${response.status}`, host: finalHost, retryable: response.status === 429 || response.status >= 500, retryAfter: response.headers.get("retry-after") }
    }

    const finalSource = redirectSource(source, response.url || source.resolvedUrl, response.headers)
    if (finalSource.type === "local" || !allowedDownloadHosts().includes(finalSource.host)) {
      throw new Error(`Recipe source redirected to a host that is not allowed: ${finalSource.host || finalHost}`)
    }
    finalHost = finalSource.host

    const contentLength = Number(response.headers.get("content-length") ?? "0")
    if (contentLength > maxDownloadBytes()) {
      throw new Error(`Recipe source download exceeds ${maxDownloadBytes()} bytes: ${source.resolvedUrl}`)
    }

    try {
      buffer = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      return { failure: networkFailure(error), host: finalHost, retryable: true }
    }
  } finally {
    // Release the connection when the body was not consumed.
    if (!response.bodyUsed) {
      await response.body?.cancel().catch(() => undefined)
    }
  }

  if (buffer.byteLength > maxDownloadBytes()) {
    throw new Error(`Recipe source download exceeds ${maxDownloadBytes()} bytes: ${source.resolvedUrl}`)
  }

  const digest = createHash("sha256").update(buffer).digest("hex")
  if (source.expectedSha256 && digest !== source.expectedSha256.toLowerCase()) {
    throw new Error(`Recipe source sha256 mismatch for ${source.resolvedUrl}: expected ${source.expectedSha256.toLowerCase()}, got ${digest}`)
  }

  return { archive: { buffer, digest, finalHost } }
}

function networkFailure(error: unknown): string {
  const { message, cause } = error instanceof Error ? error : { message: String(error), cause: undefined }
  const code = cause && typeof cause === "object" && "code" in cause ? ` (${String(cause.code)})` : ""
  // Fetch errors can quote the redirect target, whose query string may be signed.
  return `network error: ${message.replace(/(https?:\/\/[^\s?]+)\?\S*/gi, "$1")}${code}`
}

async function assertSafeZipEntries(zipPath: string): Promise<void> {
  const root = dirname(zipPath)
  const { stdout } = await executeManagedHostCommand({ command: "unzip", args: ["-Z1", zipPath], cwd: root, allowedCwdRoots: [root], label: "list recipe source zip" })
  const entries = stdout.split(/\r?\n/).filter(Boolean)
  if (entries.length > maxExtractedFiles()) {
    throw new Error(`Recipe source zip contains too many entries: ${entries.length}`)
  }

  for (const entry of entries) {
    const normalized = entry.replace(/\\/g, "/")
    if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
      throw new Error(`Recipe source zip contains an unsafe path: ${entry}`)
    }
  }
}

async function assertExtractedSourceBounds(directory: string): Promise<boolean> {
  const totals = await directoryTotals(directory)
  if (totals.files > maxExtractedFiles()) {
    throw new Error(`Recipe source extraction contains too many files: ${totals.files}`)
  }
  if (totals.bytes > maxExtractedBytes()) {
    throw new Error(`Recipe source extraction exceeds ${maxExtractedBytes()} bytes: ${totals.bytes}`)
  }
  return totals.plainTree
}

async function directoryTotals(directory: string): Promise<{ files: number; bytes: number; plainTree: boolean }> {
  let files = 0
  let bytes = 0
  let plainTree = true
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      const child = await directoryTotals(path)
      files += child.files
      bytes += child.bytes
      plainTree &&= child.plainTree
    } else if (entry.isFile()) {
      const result = await stat(path)
      files += 1
      bytes += result.size
    } else {
      // Keep readonly staging's containment checks for archives with links.
      plainTree = false
    }
  }
  return { files, bytes, plainTree }
}
