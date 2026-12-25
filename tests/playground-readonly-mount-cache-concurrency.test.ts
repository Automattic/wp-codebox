import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { access, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test from "node:test"

import { stageReadonlyPlaygroundMounts, type ReadonlyMountStaging } from "../packages/runtime-playground/src/mount-materialization.js"
import { withPlaygroundArchiveCacheLock } from "../packages/runtime-playground/src/playground-wordpress-archive-cache.js"

const CACHE_LIMIT = 8

/** Runs with a private cache, and with every source copy and tree clone passed through `onCopy`. */
async function withCache(run: (context: { root: string, cacheRoot: string, onCopy: (hook: (source: string, copy: () => Promise<void>) => Promise<void>) => void }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-mount-cache-test-"))
  const environment = { TMPDIR: process.env.TMPDIR, WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_LEASE_MS: process.env.WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_LEASE_MS }
  const originalCopy = fs.cp
  let hook: (source: string, copy: () => Promise<void>) => Promise<void> = async (_source, copy) => await copy()
  process.env.TMPDIR = root
  // Leases must outlive the wait limit when a test advances the clock past it.
  process.env.WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_LEASE_MS = String(24 * 60 * 60 * 1_000)
  fs.cp = (async (source, destination, options) => {
    await hook(String(source), async () => await originalCopy(source, destination, options))
  }) as typeof fs.cp
  syncBuiltinESMExports()
  try {
    await run({ root, cacheRoot: join(root, "wp-codebox-readonly-mount-cache-v2"), onCopy: (next) => { hook = next } })
  } finally {
    fs.cp = originalCopy
    syncBuiltinESMExports()
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  }
}

/** Each clock read moves a minute, so the next waiter reaches its limit within a few polls. */
async function withFastClock<T>(run: () => Promise<T>): Promise<T> {
  const now = Date.now
  let offset = 0
  Date.now = () => now() + (offset += 60_000)
  try {
    return await run()
  } finally {
    Date.now = now
  }
}

async function createSource(root: string, name: string): Promise<string> {
  const source = join(root, name)
  await mkdir(source)
  await writeFile(join(source, "value.txt"), name)
  return source
}

const stage = async (...sources: string[]): Promise<ReadonlyMountStaging> =>
  await stageReadonlyPlaygroundMounts(sources.map((source, index) => ({ source, target: `/mount-${index}`, mode: "readonly" })))

const cachedTrees = async (cacheRoot: string): Promise<string[]> =>
  (await readdir(cacheRoot)).filter((name) => /^[a-f0-9]{64}$/.test(name))

const isClone = (cacheRoot: string, source: string): boolean => dirname(source) === cacheRoot

test("preparations of different sources overlap", async () => {
  await withCache(async ({ root, cacheRoot, onCopy }) => {
    const sources = [await createSource(root, "first"), await createSource(root, "second")]
    const phases = { copy: Promise.withResolvers<void>(), clone: Promise.withResolvers<void>() }
    const arrived = { copy: 0, clone: 0 }
    // Neither preparation can leave a phase until both have entered it.
    onCopy(async (source, copy) => {
      const phase = isClone(cacheRoot, source) ? "clone" : "copy"
      if (++arrived[phase] === 2) phases[phase].resolve()
      await phases[phase].promise
      await copy()
    })
    await using staged = await stage(...sources)
    assert.deepEqual(arrived, { copy: 2, clone: 2 })
    assert.equal(await readFile(join(staged.mounts[0].source, "value.txt"), "utf8"), "first")
    assert.equal(await readFile(join(staged.mounts[1].source, "value.txt"), "utf8"), "second")
    assert.deepEqual((await readdir(cacheRoot)).filter((name) => name.startsWith("readonly-mount-source-") || name.startsWith(".")), [], "preparation leaves no per-source locks or temporary directories")
  })
})

test("eviction never removes a tree that is being cloned", async () => {
  await withCache(async ({ root, cacheRoot, onCopy }) => {
    const source = await createSource(root, "cloning")
    const cloning = Promise.withResolvers<string>()
    const resume = Promise.withResolvers<void>()
    onCopy(async (path, copy) => {
      if (isClone(cacheRoot, path)) {
        onCopy(async (_path, next) => await next())
        cloning.resolve(path)
        await resume.promise
      }
      await copy()
    })
    const pending = stage(source)
    const cachePath = await Promise.race([cloning.promise, pending.then(() => assert.fail("the clone was not observed"))])
    try {
      // Eligible for eviction by age as well as by count.
      await utimes(cachePath, new Date(0), new Date(0))
      for (let index = 0; index <= CACHE_LIMIT; index++) {
        await using _other = await stage(await createSource(root, `other-${index}`))
        await access(join(cachePath, "value.txt"))
      }
      assert.equal((await cachedTrees(cacheRoot)).length, CACHE_LIMIT, "unreferenced trees are still evicted")
    } finally {
      resume.resolve()
    }
    await using staged = await pending
    assert.equal(await readFile(join(staged.mounts[0].source, "value.txt"), "utf8"), "cloning")

    await using _later = await stage(await createSource(root, "later"))
    await assert.rejects(access(cachePath), /ENOENT/, "a released tree can be evicted")
    await assert.rejects(access(`${cachePath}.refs`), /ENOENT/, "eviction removes the tree's references")
  })
})

test("the cache returns to its limit after concurrent clones held it above", async () => {
  await withCache(async ({ root, cacheRoot, onCopy }) => {
    const sources = await Promise.all(Array.from({ length: CACHE_LIMIT + 4 }, async (_, index) => await createSource(root, `source-${index}`)))
    const allCloning = Promise.withResolvers<void>()
    let clones = 0
    onCopy(async (source, copy) => {
      if (isClone(cacheRoot, source)) {
        if (++clones === sources.length) allCloning.resolve()
        await allCloning.promise
        assert.ok((await readFile(join(source, "value.txt"), "utf8")).startsWith("source-"))
      }
      await copy()
    })
    await using staged = await stage(...sources)
    for (const [index, mount] of staged.mounts.entries()) {
      assert.equal(await readFile(join(mount.source, "value.txt"), "utf8"), basename(sources[index]))
    }
    assert.equal((await cachedTrees(cacheRoot)).length, CACHE_LIMIT)
  })
})

test("a slow owner of the same source does not fail its waiters", async () => {
  await withCache(async ({ root, cacheRoot, onCopy }) => {
    const source = await createSource(root, "shared")
    const copying = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    onCopy(async (_path, copy) => {
      onCopy(async (_next, nextCopy) => await nextCopy())
      copying.resolve()
      await resume.promise
      await copy()
    })
    const owner = stage(source)
    await copying.promise
    try {
      await using waiter = await withFastClock(async () => await stage(source))
      assert.equal(await readFile(join(waiter.mounts[0].source, "value.txt"), "utf8"), "shared")
    } finally {
      resume.resolve()
    }
    await using staged = await owner
    assert.equal(await readFile(join(staged.mounts[0].source, "value.txt"), "utf8"), "shared")
    assert.equal((await cachedTrees(cacheRoot)).length, 1)
  })
})

test("a lock timeout names the read-only mount cache", async () => {
  await withCache(async ({ root, cacheRoot }) => {
    const source = await createSource(root, "blocked")
    await withPlaygroundArchiveCacheLock(cacheRoot, "readonly-mount-cache", async ({ path }) => {
      await assert.rejects(withFastClock(async () => await stage(source)), (error: Error) => {
        assert.equal(error.message, `Timed out waiting for read-only mount cache lock: ${path}`)
        return true
      })
      await assert.rejects(
        withFastClock(async () => await withPlaygroundArchiveCacheLock(cacheRoot, "readonly-mount-cache", async () => undefined)),
        /Timed out waiting for WordPress archive cache lock: /,
        "the archive lock keeps its own message",
      )
    })
  })
})
