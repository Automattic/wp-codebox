import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { allowedDownloadHosts, isSha256, maxDownloadBytes, sourceCacheDirectory } from "./source-policy.js"

const ENTRY_SCHEMA = "wp-codebox/source-cache-entry/v1"

export interface CacheableSource {
  resolvedUrl: string
  host: string
  expectedSha256?: string
}

/** A downloaded archive and the host that finally served it. */
export interface SourceArchive {
  buffer: Buffer
  digest: string
  finalHost: string
}

/**
 * Archives are stored by digest, with one small entry file per cache key naming
 * the digest and serving host. Both are published by rename, archive first, so
 * readers and concurrent writers never need a lock.
 */
export async function readCachedSource(source: CacheableSource): Promise<SourceArchive | undefined> {
  const directory = sourceCacheDirectory()
  const key = sourceCacheKey(source)
  if (!directory || !key || !allowedDownloadHosts().includes(source.host)) {
    return undefined
  }

  try {
    const entry = JSON.parse(await readFile(entryPath(directory, key), "utf8")) as { schema?: unknown; sha256?: unknown; finalHost?: unknown } | null
    if (entry?.schema !== ENTRY_SCHEMA || typeof entry.sha256 !== "string" || !isSha256(entry.sha256) || typeof entry.finalHost !== "string") {
      return undefined
    }
    if (source.expectedSha256 && entry.sha256 !== source.expectedSha256.toLowerCase()) {
      return undefined
    }
    // The host policy may be stricter now than when the entry was written.
    if (!allowedDownloadHosts().includes(entry.finalHost)) {
      return undefined
    }

    const path = archivePath(directory, entry.sha256)
    const file = await lstat(path)
    if (!file.isFile() || file.size > maxDownloadBytes()) {
      return undefined
    }
    const buffer = await readFile(path)
    const digest = createHash("sha256").update(buffer).digest("hex")
    if (digest !== entry.sha256 || buffer.byteLength > maxDownloadBytes()) {
      return undefined
    }
    return { buffer, digest, finalHost: entry.finalHost }
  } catch {
    // Missing, unreadable, or malformed entries are misses; the download replaces them.
    return undefined
  }
}

/** Best effort: an unusable cache must not fail a source that downloaded correctly. */
export async function writeCachedSource(source: CacheableSource, archive: SourceArchive): Promise<void> {
  const directory = sourceCacheDirectory()
  const key = sourceCacheKey(source)
  if (!directory || !key) {
    return
  }

  try {
    await writeAtomically(archivePath(directory, archive.digest), archive.buffer)
    await writeAtomically(entryPath(directory, key), `${JSON.stringify({ schema: ENTRY_SCHEMA, sha256: archive.digest, finalHost: archive.finalHost })}\n`)
  } catch (error) {
    console.warn(`[wp-codebox] source-cache-write-failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function sourceCacheKey(source: CacheableSource): string | undefined {
  if (source.expectedSha256) {
    return isSha256(source.expectedSha256) ? `sha256-${source.expectedSha256.toLowerCase()}` : undefined
  }
  return isImmutableReleaseUrl(source.resolvedUrl) ? `url-${createHash("sha256").update(source.resolvedUrl).digest("hex")}` : undefined
}

function isImmutableReleaseUrl(value: string): boolean {
  const url = new URL(value)
  return url.protocol === "https:" && url.host === "github.com" && /^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+$/.test(url.pathname)
}

function entryPath(directory: string, key: string): string {
  return join(directory, "entries", `${key}.json`)
}

function archivePath(directory: string, digest: string): string {
  return join(directory, "archives", `${digest}.zip`)
}

async function writeAtomically(path: string, contents: Buffer | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}-${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, contents, { flag: "wx" })
    await rename(temporaryPath, path)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    throw error
  }
}
