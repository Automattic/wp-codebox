import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { materializationPhaseResult, namedFileTreeSkipPolicy, namedFileTreeSkipPolicyNames, pathIsWithinRoot, phpStringArrayLiteral, type MaterializationDiagnostic, type MaterializationPhaseResult, type MountSpec } from "@automattic/wp-codebox-core"
import type { PlaygroundCliServer } from "./preview-server.js"
import { SKIPPED_CAPTURE_DIRECTORIES } from "./artifacts.js"
import { acquirePlaygroundArchiveReference, playgroundArchiveIsReferenced, removePlaygroundArchiveReferences, removeReleasedPlaygroundArchiveCacheLock, withPlaygroundArchiveCacheLock, type PlaygroundArchiveReference } from "./playground-wordpress-archive-cache.js"

export interface HostMountSnapshot {
  mountIndex: number
  target: string
  files: Record<string, string>
  excludedPaths?: string[]
}

export interface VfsMountSnapshot {
  mountIndex: number
  target: string
  authoritative?: boolean
  files: Array<{
    relativePath: string
    sha256: string
    contentsBase64?: string
  }>
}

export interface MountMaterializationResult {
  materialized: number
  deleted: number
  skipped: number
  phaseResult: MaterializationPhaseResult
}

export interface ReadonlyMountStaging {
  mounts: MountSpec[]
  diagnostics: MaterializationDiagnostic[]
  phaseResult: MaterializationPhaseResult
  [Symbol.asyncDispose](): Promise<void>
}

const READONLY_MOUNT_SKIPPED_DIRECTORIES = namedFileTreeSkipPolicy("captured-mount")
// Skip only known run outputs, not arbitrary dotfiles or dependency lockfiles.
const READONLY_MOUNT_PHPUNIT_CACHE_NAMES = new Set([".phpunit.result.cache", ".phpunit.cache"])
const READONLY_MOUNT_SOURCE_ATTEMPTS = 3
const STAGED_FILE_CHUNK_SIZE = 256 * 1024
const READONLY_MOUNT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1_000
const READONLY_MOUNT_CACHE_MAX_COUNT = 8

interface ReadonlyMountPreparation {
  mode: "cache-hit" | "cache-miss"
  bytes: number
  files: number
  elapsedMs: number
}

interface ReadonlyMountSourceGeneration {
  fingerprint: string
  entries: ReadonlyMap<string, string>
  bytes: number
  files: number
}

class ReadonlyMountSourceChanged extends Error {
  constructor(readonly paths: string[], cause?: unknown) {
    super("Readonly mount source changed", { cause })
  }
}

class ReadonlyMountCacheLockTimeout extends Error {
  constructor(lockPath: string) {
    super(`Timed out waiting for read-only mount cache lock: ${lockPath}`)
  }
}

class ReadonlyMountSourceLockTimeout extends Error {
  constructor(lockPath: string) {
    super(`Timed out waiting for read-only mount source lock: ${lockPath}`)
  }
}

/** A cached tree that cannot be evicted until its reference is released. */
interface ReferencedReadonlyMountTree {
  reference: PlaygroundArchiveReference
  generation: ReadonlyMountSourceGeneration
  diagnostics: MaterializationDiagnostic[]
  mode: ReadonlyMountPreparation["mode"]
}

function needsReadonlySnapshot(mount: MountSpec): boolean {
  return mount.mode === "readonly" && mount.sourceOwnership !== "run-disposable"
}

/**
 * Playground's Node filesystem mount handler is writable. Snapshot readonly
 * inputs unless the caller already owns an isolated, disposable copy.
 */
export async function stageReadonlyPlaygroundMounts(mounts: MountSpec[]): Promise<ReadonlyMountStaging> {
  const snapshotCount = mounts.filter(needsReadonlySnapshot).length
  if (snapshotCount === 0) {
    return {
      mounts,
      diagnostics: [],
      phaseResult: readonlyMountStagingPhaseResult(0, []),
      async [Symbol.asyncDispose]() {},
    }
  }

  const root = await mkdtemp(join(tmpdir(), "wp-codebox-readonly-mounts-"))
  try {
    const stagedMountResults = await Promise.allSettled(mounts.map(async (mount, index) => {
      if (!needsReadonlySnapshot(mount)) {
        return { mount, diagnostics: [] }
      }
      const source = join(root, `${index}-${basename(mount.source) || "mount"}`)
      const resolvedSource = await realpath(mount.source)
      const containmentRoot = mount.sourceRoot === undefined ? resolvedSource : await realpath(mount.sourceRoot)
      if (!pathIsWithinRoot(resolvedSource, containmentRoot)) {
        throw new Error(`Readonly mount sourceRoot must contain the mount source: ${mount.target}`)
      }
      const diagnostics: MaterializationDiagnostic[] = []
      const startedAt = Date.now()
      let preparation: ReadonlyMountPreparation
      if (mount.type === "file") {
        await cp(resolvedSource, source, { dereference: true })
        const sourceStat = await stat(source)
        preparation = { mode: "cache-miss", bytes: sourceStat.size, files: 1, elapsedMs: Date.now() - startedAt }
      } else {
        preparation = await prepareReadonlyDirectory(mount, index, { source: resolvedSource, containmentRoot }, source, diagnostics)
      }
      diagnostics.sort((left, right) => String(left.metadata?.path) < String(right.metadata?.path) ? -1 : String(left.metadata?.path) > String(right.metadata?.path) ? 1 : 0)
      const stagedMount = { ...mount, source }
      delete stagedMount.sourceRoot
      return { mount: stagedMount, diagnostics, preparation }
    }))
    const failedMount = stagedMountResults.find((result) => result.status === "rejected")
    if (failedMount?.status === "rejected") {
      throw failedMount.reason
    }
    const stagedMounts = stagedMountResults.map((result) => {
      if (result.status !== "fulfilled") {
        throw result.reason
      }
      return result.value.mount
    })
    const diagnostics = stagedMountResults.flatMap((result) => result.status === "fulfilled" ? result.value.diagnostics : [])
    const preparations = stagedMountResults.flatMap((result) => result.status === "fulfilled" && result.value.preparation ? [result.value.preparation] : [])
    return {
      mounts: stagedMounts,
      diagnostics,
      phaseResult: readonlyMountStagingPhaseResult(snapshotCount, diagnostics, preparations),
      async [Symbol.asyncDispose]() {
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

interface ReadonlyMountTree {
  source: string
  containmentRoot: string
}

async function prepareReadonlyDirectory(mount: MountSpec, mountIndex: number, tree: ReadonlyMountTree, destination: string, diagnostics: MaterializationDiagnostic[]): Promise<ReadonlyMountPreparation> {
  const startedAt = Date.now()
  const cacheRoot = join(tmpdir(), "wp-codebox-readonly-mount-cache-v2")
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })

  const changedPaths = new Set<string>()
  let cloneFailed = false
  for (let attempt = 1; ;) {
    try {
      const cached = await referenceReadonlyMountTree(cacheRoot, mount, mountIndex, tree)
      const cachePath = cached.reference.archivePath
      let cloned = false
      try {
        // The reference, not a lock, keeps this tree from being evicted.
        await cp(cachePath, destination, { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE })
        cloned = true
      } catch (error) {
        if (cloneFailed || (error as { code?: unknown }).code !== "ENOENT") throw error
        cloneFailed = true
      } finally {
        await cached.reference.release()
      }
      if (!cloned) {
        // A prior interrupted or raced preparation can leave missing descendants.
        await discardReadonlyMountTree(cacheRoot, cachePath)
        await rm(destination, { recursive: true, force: true })
        continue
      }
      await trimReadonlyMountCache(cacheRoot)
      diagnostics.push(...cached.diagnostics)
      return { mode: cached.mode, bytes: cached.generation.bytes, files: cached.generation.files, elapsedMs: Date.now() - startedAt }
    } catch (error) {
      if (!(error instanceof ReadonlyMountSourceChanged)) throw error
      for (const path of error.paths) changedPaths.add(path)
      if (attempt === READONLY_MOUNT_SOURCE_ATTEMPTS) {
        const paths = [...changedPaths].sort()
        const remaining = paths.length > 10 ? ` (+${paths.length - 10} more)` : ""
        throw new Error(`Readonly mount source changed while preparing snapshot after ${attempt} attempts: ${mount.target} (source: ${tree.source}; changed paths: ${paths.slice(0, 10).map((path) => JSON.stringify(path)).join(", ")}${remaining})`, { cause: error })
      }
      await delay(25 * 2 ** (attempt - 1))
      attempt++
    }
  }
}

async function referenceReadonlyMountTree(cacheRoot: string, mount: MountSpec, mountIndex: number, tree: ReadonlyMountTree): Promise<ReferencedReadonlyMountTree> {
  const reuse = async (): Promise<{ generation: ReadonlyMountSourceGeneration, diagnostics: MaterializationDiagnostic[], cached?: ReferencedReadonlyMountTree }> => {
    const diagnostics: MaterializationDiagnostic[] = []
    const generation = await readonlyMountSourceGeneration(mount, mountIndex, tree, diagnostics)
    const cachePath = join(cacheRoot, generation.fingerprint)
    // Look before locking so a plain miss takes the shared lock only to publish.
    const reference = await directoryExists(cachePath)
      ? await withReadonlyMountCacheLock(cacheRoot, async () => await directoryExists(cachePath) ? await referenceReadonlyCachePath(cachePath) : undefined)
      : undefined
    return { generation, diagnostics, cached: reference && { reference, generation, diagnostics, mode: "cache-hit" } }
  }
  const prepare = async (): Promise<ReferencedReadonlyMountTree> => {
    // Scan again: the source may have changed, or its tree may have been
    // published, while another preparation held the source lock.
    const { generation, diagnostics, cached } = await reuse()
    if (cached) return cached
    const temporary = await mkdtemp(join(cacheRoot, ".prepare-"))
    try {
      const prepared = join(temporary, "tree")
      const staged = await readonlyMountSourceGeneration(mount, mountIndex, tree, [], prepared)
      // Compare what the copy walk saw too: an entry may have appeared
      // only during that walk, leaving both source scans identical.
      assertSameReadonlyGeneration(generation, staged)
      const verified = await readonlyMountSourceGeneration(mount, mountIndex, tree, [])
      assertSameReadonlyGeneration(generation, verified)
      const cachePath = join(cacheRoot, generation.fingerprint)
      const reference = await withReadonlyMountCacheLock(cacheRoot, async () => {
        if (!await directoryExists(cachePath)) await rename(prepared, cachePath)
        await retainReadonlyMountCache(cacheRoot, temporary, cachePath)
        return await referenceReadonlyCachePath(cachePath)
      })
      return { reference, generation, diagnostics, mode: "cache-miss" }
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  const { cached } = await reuse()
  if (cached) return cached
  const sourceLock = `readonly-mount-source-${createHash("sha256").update(JSON.stringify([tree.source, tree.containmentRoot])).digest("hex")}`
  try {
    return await withPlaygroundArchiveCacheLock(cacheRoot, sourceLock, prepare, (lockPath) => new ReadonlyMountSourceLockTimeout(lockPath))
  } catch (error) {
    if (!(error instanceof ReadonlyMountSourceLockTimeout)) throw error
    // This lock only avoids duplicate copies, and its owner may just be slow.
    // Publishing is atomic, so preparing alongside it is safe.
    return await prepare()
  } finally {
    await removeReleasedPlaygroundArchiveCacheLock(cacheRoot, sourceLock)
  }
}

/** Guards publishing, referencing and evicting trees. Never scan or copy a tree while holding it. */
async function withReadonlyMountCacheLock<T>(cacheRoot: string, callback: () => Promise<T>): Promise<T> {
  return await withPlaygroundArchiveCacheLock(cacheRoot, "readonly-mount-cache", callback, (lockPath) => new ReadonlyMountCacheLockTimeout(lockPath))
}

async function referenceReadonlyCachePath(cachePath: string): Promise<PlaygroundArchiveReference> {
  // Released references stay on disk until pruned; a hot tree is never evicted.
  await playgroundArchiveIsReferenced(cachePath)
  return await acquirePlaygroundArchiveReference(cachePath)
}

function assertSameReadonlyGeneration(before: ReadonlyMountSourceGeneration, after: ReadonlyMountSourceGeneration): void {
  if (before.fingerprint === after.fingerprint) return
  const paths = new Set([...before.entries.keys(), ...after.entries.keys()])
  throw new ReadonlyMountSourceChanged([...paths].filter((path) => before.entries.get(path) !== after.entries.get(path)))
}

async function readReadonlySourcePath<T>(path: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") throw new ReadonlyMountSourceChanged([path || "."], error)
    throw error
  }
}

// Use the same walk for scans and copies so exclusions, symlink handling,
// and the recorded view of the tree cannot drift apart.
async function readonlyMountSourceGeneration(mount: MountSpec, mountIndex: number, { source, containmentRoot }: ReadonlyMountTree, diagnostics: MaterializationDiagnostic[], destination?: string): Promise<ReadonlyMountSourceGeneration> {
  const entries = new Map<string, string>()
  let bytes = 0
  let files = 0
  const visit = async (directory: string, relativeDirectory: string, ancestors: ReadonlySet<string>): Promise<void> => {
    if (destination !== undefined) await mkdir(join(destination, relativeDirectory), { recursive: true })
    const children = await readReadonlySourcePath(relativeDirectory, () => readdir(directory))
    children.sort()
    for (const name of children) {
      if (READONLY_MOUNT_PHPUNIT_CACHE_NAMES.has(name)) continue
      const path = join(directory, name)
      const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name
      let entryStat = await readReadonlySourcePath(relativePath, () => lstat(path))
      let target = path
      let linkTarget = ""
      if (entryStat.isSymbolicLink()) {
        try {
          target = await realpath(path)
        } catch {
          addReadonlySymlinkDiagnostic(diagnostics, mount, mountIndex, relativePath, "dangling-target")
          continue
        }
        if (!pathIsWithinRoot(target, containmentRoot)) {
          addReadonlySymlinkDiagnostic(diagnostics, mount, mountIndex, relativePath, "source-escape")
          continue
        }
        linkTarget = relative(containmentRoot, target) || "."
        entryStat = await readReadonlySourcePath(relativePath, () => stat(target))
      } else if (entryStat.isDirectory()) {
        if (READONLY_MOUNT_SKIPPED_DIRECTORIES.has(name)) continue
        target = await readReadonlySourcePath(relativePath, () => realpath(path))
        if (!pathIsWithinRoot(target, containmentRoot)) throw new ReadonlyMountSourceChanged([relativePath])
      }
      if (entryStat.isDirectory()) {
        if (READONLY_MOUNT_SKIPPED_DIRECTORIES.has(name)) continue
        if (ancestors.has(target)) {
          addReadonlySymlinkDiagnostic(diagnostics, mount, mountIndex, relativePath, "directory-cycle")
          continue
        }
        // Keep empty directories, but omit directory timestamps: even an
        // excluded scratch file changes its parent's mtime and ctime.
        entries.set(relativePath, `directory:${linkTarget}`)
        await visit(target, relativePath, new Set([...ancestors, target]))
      } else {
        files++
        bytes += entryStat.size
        entries.set(relativePath, `file:${entryStat.size}:${entryStat.mtimeMs}:${linkTarget}`)
        if (destination !== undefined) {
          await readReadonlySourcePath(relativePath, () => cp(target, join(destination, relativePath)))
        }
      }
    }
  }
  await visit(source, "", new Set([source]))
  const fingerprint = createHash("sha256").update(JSON.stringify([source, containmentRoot, [...entries]])).digest("hex")
  return { fingerprint, entries, bytes, files }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch {
    return false
  }
}

async function readonlyMountCacheTrees(cacheRoot: string): Promise<string[]> {
  const entries = await readdir(cacheRoot, { withFileTypes: true })
  return entries.filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)).map((entry) => join(cacheRoot, entry.name))
}

/**
 * Requires the shared cache lock. Evicted trees are only moved into `trash`, so
 * the caller can do the slow recursive removal after releasing the lock.
 */
async function retainReadonlyMountCache(cacheRoot: string, trash: string, current?: string): Promise<void> {
  const now = Date.now()
  const candidates = await Promise.all((await readonlyMountCacheTrees(cacheRoot)).map(async (path) => ({ path, stat: await lstat(path), referenced: await playgroundArchiveIsReferenced(path) })))
  const removable = candidates.filter((entry) => entry.path !== current && !entry.referenced).sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs)
  const excessCount = Math.max(0, candidates.length - READONLY_MOUNT_CACHE_MAX_COUNT)
  for (const [index, entry] of removable.entries()) {
    if (now - entry.stat.mtimeMs > READONLY_MOUNT_CACHE_MAX_AGE_MS || index < excessCount) await evictReadonlyMountTree(entry.path, trash)
  }
}

async function evictReadonlyMountTree(path: string, trash: string): Promise<void> {
  await rename(path, join(trash, basename(path)))
  await removePlaygroundArchiveReferences(path)
}

async function withReadonlyMountCacheEviction(cacheRoot: string, evict: (trash: string) => Promise<void>): Promise<void> {
  const trash = await mkdtemp(join(cacheRoot, ".evict-"))
  try {
    await withReadonlyMountCacheLock(cacheRoot, async () => await evict(trash))
  } finally {
    await rm(trash, { recursive: true, force: true })
  }
}

async function discardReadonlyMountTree(cacheRoot: string, cachePath: string): Promise<void> {
  await withReadonlyMountCacheEviction(cacheRoot, async (trash) => {
    if (await directoryExists(cachePath) && !await playgroundArchiveIsReferenced(cachePath)) await evictReadonlyMountTree(cachePath, trash)
  })
}

/** Trees being cloned can hold the cache over its limit; restore it once they are released. */
async function trimReadonlyMountCache(cacheRoot: string): Promise<void> {
  if ((await readonlyMountCacheTrees(cacheRoot)).length <= READONLY_MOUNT_CACHE_MAX_COUNT) return
  try {
    await withReadonlyMountCacheEviction(cacheRoot, async (trash) => await retainReadonlyMountCache(cacheRoot, trash))
  } catch (error) {
    // The clone is already complete, and the next publication trims again.
    if (!(error instanceof ReadonlyMountCacheLockTimeout)) throw error
  }
}

function addReadonlySymlinkDiagnostic(diagnostics: MaterializationDiagnostic[], mount: MountSpec, mountIndex: number, path: string, reason: "dangling-target" | "source-escape" | "directory-cycle"): void {
  diagnostics.push({
    code: "readonly-mount-symlink-skipped",
    message: `Skipped ${reason} symlink in readonly mount: ${path}`,
    severity: "warning",
    phase: "playground-readonly-mount-staging",
    metadata: {
      mountIndex,
      mountTarget: mount.target,
      path,
      reason,
    },
  })
}

function readonlyMountStagingPhaseResult(mounts: number, diagnostics: MaterializationDiagnostic[], preparations: ReadonlyMountPreparation[] = []): MaterializationPhaseResult {
  return materializationPhaseResult({
    phase: "playground-readonly-mount-staging",
    status: mounts > 0 ? "completed" : "skipped",
    metadata: {
      mounts,
      skipped: diagnostics.length,
      diagnostics,
      preparation: {
        mode: preparations.length === 0 ? "none" : preparations.every((preparation) => preparation.mode === "cache-hit") ? "cache-hit" : preparations.every((preparation) => preparation.mode === "cache-miss") ? "cache-miss" : "mixed",
        reused: preparations.filter((preparation) => preparation.mode === "cache-hit").length,
        bytes: preparations.reduce((total, preparation) => total + preparation.bytes, 0),
        files: preparations.reduce((total, preparation) => total + preparation.files, 0),
        elapsedMs: preparations.reduce((total, preparation) => total + preparation.elapsedMs, 0),
      },
    },
  })
}

function mountMaterializationResult(input: Omit<MountMaterializationResult, "phaseResult">): MountMaterializationResult {
  return {
    ...input,
    phaseResult: materializationPhaseResult({
      phase: "playground-vfs-mount-materialization",
      status: input.materialized > 0 || input.deleted > 0 ? "completed" : "skipped",
      metadata: input,
    }),
  }
}

export async function materializePlaygroundMountsFromVfs(server: PlaygroundCliServer, mounts: MountSpec[]): Promise<MountMaterializationResult> {
  const writableDirectoryMounts = mounts
    .map((mount, mountIndex) => ({ mount, mountIndex }))
    .filter(({ mount }) => mount.mode === "readwrite" && mount.type !== "file" && mountMaterializesVfsToHost(mount))
  if (writableDirectoryMounts.length === 0) {
    return mountMaterializationResult({ materialized: 0, deleted: 0, skipped: 0 })
  }

  const hostSnapshots: HostMountSnapshot[] = []
  for (const { mount, mountIndex } of writableDirectoryMounts) {
    hostSnapshots.push({
      mountIndex,
      target: mount.target,
      files: await hostFileHashes(mount.source),
      excludedPaths: nestedMountPaths(mounts, mountIndex, mount.target),
    })
  }

  const response = await server.playground.run({ code: vfsMountSnapshotPhp(hostSnapshots) })
  const parsed = JSON.parse(response.text || "{}") as { mounts?: VfsMountSnapshot[] }
  return applyVfsMountSnapshots(mounts, parsed.mounts ?? [])
}

export async function materializePlaygroundStagedFiles(server: PlaygroundCliServer, mounts: MountSpec[]): Promise<number> {
  let materialized = 0
  for (const mount of mounts) {
    if (mount.type !== "file") continue

    // The target can be a writable NodeFS mount of mount.source. The first
    // truncating write would otherwise shorten the file being streamed.
    const snapshotDirectory = await mkdtemp(join(tmpdir(), "wp-codebox-staged-file-"))
    const snapshot = join(snapshotDirectory, basename(mount.source) || "staged-file")
    try {
      await cp(mount.source, snapshot)
      const handle = await open(snapshot, "r")
      try {
        const buffer = Buffer.allocUnsafe(STAGED_FILE_CHUNK_SIZE)
        const hash = createHash("sha256")
        let position = 0
        let append = false
        do {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
          const contents = buffer.subarray(0, bytesRead)
          hash.update(contents)
          const response = await server.playground.run({ code: stagedFileWritePhp(mount.target, contents.toString("base64"), append) })
          const result = JSON.parse(response.text || "{}") as { schema?: string; written?: number }
          if (result.schema !== "wp-codebox/staged-file-write/v1" || result.written !== bytesRead) {
            throw new Error(`Could not materialize staged file at ${mount.target}`)
          }
          position += bytesRead
          append = true
          if (bytesRead === 0 || bytesRead < buffer.length) break
        } while (true)

        const response = await server.playground.run({ code: stagedFileVerificationPhp(mount.target) })
        const result = JSON.parse(response.text || "{}") as { schema?: string; bytes?: number; sha256?: string }
        const expectedSha256 = hash.digest("hex")
        if (result.schema !== "wp-codebox/staged-file-verification/v1" || result.bytes !== position || result.sha256 !== expectedSha256) {
          throw new Error(`Staged file verification failed at ${mount.target}: expected ${position} bytes sha256 ${expectedSha256}, received ${typeof result.bytes === "number" ? result.bytes : "unknown"} bytes sha256 ${typeof result.sha256 === "string" ? result.sha256 : "unknown"}`)
        }
      } finally {
        await handle.close()
      }
    } finally {
      await rm(snapshotDirectory, { recursive: true, force: true })
    }
    materialized++
  }
  return materialized
}

function stagedFileWritePhp(target: string, contentsBase64: string, append: boolean): string {
  const payload = JSON.stringify(JSON.stringify({ target, contentsBase64, append }))
  return `<?php
$payload = json_decode(${payload}, true);
$target = (string) ($payload['target'] ?? '');
$contents = base64_decode((string) ($payload['contentsBase64'] ?? ''), true);
$written = false;
if ('' !== $target && !str_contains($target, "\0") && false !== $contents) {
    $directory = dirname($target);
    if ((is_dir($directory) || mkdir($directory, 0777, true) || is_dir($directory))) {
        $written = file_put_contents($target, $contents, !empty($payload['append']) ? FILE_APPEND : 0);
    }
}
echo json_encode(array('schema' => 'wp-codebox/staged-file-write/v1', 'written' => false === $written ? -1 : $written), JSON_UNESCAPED_SLASHES);
`
}

function stagedFileVerificationPhp(target: string): string {
  const payload = JSON.stringify(JSON.stringify({ target }))
  return `<?php
$payload = json_decode(${payload}, true);
$target = (string) ($payload['target'] ?? '');
$bytes = -1;
$sha256 = '';
if ('' !== $target && !str_contains($target, "\0") && is_file($target)) {
    $size = filesize($target);
    $hash = hash_file('sha256', $target);
    if (false !== $size && false !== $hash) {
        $bytes = $size;
        $sha256 = $hash;
    }
}
echo json_encode(array('schema' => 'wp-codebox/staged-file-verification/v1', 'bytes' => $bytes, 'sha256' => $sha256), JSON_UNESCAPED_SLASHES);
`
}

function nestedMountPaths(mounts: MountSpec[], mountIndex: number, parentTarget: string): string[] {
  const normalizedParent = parentTarget.replace(/\/+$/, "")
  return mounts
    .slice(mountIndex + 1)
    .map((mount) => mount.target.replace(/\/+$/, ""))
    .filter((target) => target.startsWith(`${normalizedParent}/`))
    .map((target) => target.slice(normalizedParent.length + 1))
}

function mountMaterializesVfsToHost(mount: MountSpec): boolean {
  return Boolean(mount.metadata && typeof mount.metadata === "object" && !Array.isArray(mount.metadata) && mount.metadata.materializeVfsToHost === true)
}

export async function applyVfsMountSnapshots(mounts: MountSpec[], snapshots: VfsMountSnapshot[]): Promise<MountMaterializationResult> {
  const result = { materialized: 0, deleted: 0, skipped: 0 }

  for (const snapshot of snapshots) {
    const mount = mounts[snapshot.mountIndex]
    if (!mount || mount.mode !== "readwrite" || mount.type === "file" || snapshot.authoritative === false) {
      result.skipped++
      continue
    }

    const present = new Set<string>()
    const writableFiles: typeof snapshot.files = []
    for (const file of snapshot.files) {
      if (!containedHostPath(mount.source, file.relativePath)) {
        result.skipped++
        continue
      }
      present.add(file.relativePath)
      writableFiles.push(file)
    }
    for (const file of writableFiles) {
      if (file.contentsBase64 === undefined) {
        continue
      }
      const hostPath = containedHostPath(mount.source, file.relativePath)
      if (!hostPath) {
        result.skipped++
        continue
      }
      await mkdir(dirname(hostPath), { recursive: true })
      await writeFile(hostPath, Buffer.from(file.contentsBase64, "base64"))
      result.materialized++
    }

    if (mount.metadata && typeof mount.metadata === "object" && !Array.isArray(mount.metadata) && (mount.metadata as { materializeDeletes?: unknown }).materializeDeletes === true) {
      const existing = await hostFileHashes(mount.source)
      for (const relativePath of Object.keys(existing)) {
        if (present.has(relativePath)) {
          continue
        }
        const hostPath = containedHostPath(mount.source, relativePath)
        if (!hostPath) {
          result.skipped++
          continue
        }
        await rm(hostPath, { force: true })
        result.deleted++
      }
    }
  }

  return mountMaterializationResult(result)
}

function containedHostPath(root: string, relativePath: string): string | undefined {
  if (!relativePath || isAbsolute(relativePath)) {
    return undefined
  }
  const rootPath = resolve(root)
  const hostPath = resolve(rootPath, relativePath)
  const pathWithinRoot = relative(rootPath, hostPath)
  if (!pathWithinRoot || pathWithinRoot.startsWith("..") || isAbsolute(pathWithinRoot)) {
    return undefined
  }
  return hostPath
}

async function hostFileHashes(directory: string, relativeDirectory = ""): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  let entries
  try {
    entries = await readdir(join(directory, relativeDirectory), { withFileTypes: true })
  } catch {
    return files
  }

  for (const entry of entries) {
    if (entry.isDirectory() && SKIPPED_CAPTURE_DIRECTORIES.has(entry.name)) {
      continue
    }
    const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
    const absolutePath = join(directory, relativePath)
    if (entry.isDirectory()) {
      Object.assign(files, await hostFileHashes(directory, relativePath))
      continue
    }
    if (!entry.isFile()) {
      continue
    }
    files[relativePath] = createHash("sha256").update(await readFile(absolutePath)).digest("hex")
  }

  return files
}

export function vfsMountSnapshotPhp(hostSnapshots: HostMountSnapshot[]): string {
  const payload = JSON.stringify(JSON.stringify({ mounts: hostSnapshots }))
  const skipList = phpStringArrayLiteral(namedFileTreeSkipPolicyNames("captured-mount"))
  return `<?php
$payload = json_decode(${payload}, true);
$skip = array_fill_keys(${skipList}, true);

function wp_codebox_vfs_mount_files(string $root, array $host_hashes, array $skip, array $excluded_paths): array {
    $files = array();
    $walk = function (string $directory, string $relative_directory) use (&$walk, &$files, $root, $host_hashes, $skip, $excluded_paths): void {
        if (!is_dir($directory)) {
            return;
        }
        $entries = scandir($directory);
        if (false === $entries) {
            return;
        }
        foreach ($entries as $entry) {
            if ('.' === $entry || '..' === $entry) {
                continue;
            }
            if (isset($skip[$entry]) && is_dir($directory . '/' . $entry)) {
                continue;
            }
            $relative_path = '' === $relative_directory ? $entry : $relative_directory . '/' . $entry;
            $path = $directory . '/' . $entry;
            $excluded = false;
            foreach ($excluded_paths as $excluded_path) {
                if ($relative_path === $excluded_path || str_starts_with($relative_path, $excluded_path . '/')) {
                    $excluded = true;
                    break;
                }
            }
            if ($excluded) {
                continue;
            }
            if (is_dir($path)) {
                $walk($path, $relative_path);
                continue;
            }
            if (!is_file($path)) {
                continue;
            }
            $hash = hash_file('sha256', $path);
            $file = array(
                'relativePath' => $relative_path,
                'sha256' => $hash,
            );
            if (($host_hashes[$relative_path] ?? '') !== $hash) {
                $contents = file_get_contents($path);
                $file['contentsBase64'] = false === $contents ? '' : base64_encode($contents);
            }
            $files[] = $file;
        }
    };
    $walk(rtrim($root, '/'), '');
    return $files;
}

$mounts = array();
foreach (($payload['mounts'] ?? array()) as $mount) {
    $target = (string) ($mount['target'] ?? '');
    if ('' === $target || !is_dir($target)) {
        $mounts[] = array(
            'mountIndex' => (int) ($mount['mountIndex'] ?? -1),
            'target' => $target,
            'authoritative' => false,
            'files' => array(),
        );
        continue;
    }
    $mounts[] = array(
        'mountIndex' => (int) ($mount['mountIndex'] ?? -1),
        'target' => $target,
        'authoritative' => true,
        'files' => wp_codebox_vfs_mount_files($target, is_array($mount['files'] ?? null) ? $mount['files'] : array(), $skip, is_array($mount['excludedPaths'] ?? null) ? $mount['excludedPaths'] : array()),
    );
}

echo json_encode(array('schema' => 'wp-codebox/vfs-mount-snapshot/v1', 'mounts' => $mounts), JSON_UNESCAPED_SLASHES);
`
}
