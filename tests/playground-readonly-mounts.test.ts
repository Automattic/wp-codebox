import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { startPlaygroundCliServer, type PlaygroundCliModule } from "../packages/runtime-playground/src/playground-cli-runner.js"
import { stageReadonlyPlaygroundMounts } from "../packages/runtime-playground/src/mount-materialization.js"
import type { BrowserStartupProgressEvent, MaterializationDiagnostic, RuntimeCreateSpec } from "../packages/runtime-core/src/index.js"

const execFileAsync = promisify(execFile)

const root = await mkdtemp(join(tmpdir(), "wp-codebox-readonly-mounts-"))
const readonlySource = join(root, "readonly.bin")
const readwriteSource = join(root, "readwrite.bin")
const wpConfigSource = join(root, "wp-config.php")
const readonlyBytes = Buffer.from([0, 255, 1, 2, 3, 127, 128])
const readwriteBytes = Buffer.from([10, 20, 30])
await writeFile(readonlySource, readonlyBytes)
await writeFile(readwriteSource, readwriteBytes)
await writeFile(wpConfigSource, "<?php // external database config\n")

const spec: RuntimeCreateSpec = {
  backend: "wordpress-playground",
  environment: { version: "6.8", phpVersion: "8.4", blueprint: {} },
  policy: { network: "deny", filesystem: "readwrite-mounts", commands: ["wordpress.run-php"], secrets: "none", approvals: "never" },
}

let mountedReadonlyPath = ""
const startupProgress: BrowserStartupProgressEvent[] = []
const cliModule: PlaygroundCliModule = {
  async runCLI(options) {
    const readonlyMount = options.mount.find((mount) => mount.vfsPath === "/readonly")
    const readwriteMount = options.mount.find((mount) => mount.vfsPath === "/readwrite")
    const pluginMount = options.mount.find((mount) => mount.vfsPath === "/wordpress/wp-content/plugins/tracked-symlink-plugin")
    const wpConfigMount = options["mount-before-install"]?.find((mount) => mount.vfsPath === "/wordpress/wp-config.php")
    assert.ok(readonlyMount)
    assert.ok(readwriteMount)
    assert.ok(pluginMount)
    assert.ok(wpConfigMount)
    assert.match(await readFile(join(pluginMount.hostPath, "plugin.php"), "utf8"), /Plugin Name: Tracked Symlink Fixture/)
    assert.equal(await readFile(join(pluginMount.hostPath, "includes", "runtime.php"), "utf8"), "<?php return 'runtime';\n")
    assert.equal(await readFile(join(pluginMount.hostPath, "runtime-link.php"), "utf8"), "<?php return 'runtime';\n")
    assert.equal(await readFile(join(pluginMount.hostPath, "runtime-chain.php"), "utf8"), "<?php return 'runtime';\n")
    await assert.rejects(access(join(pluginMount.hostPath, "build.sh")), /ENOENT/)
    await assert.rejects(access(join(pluginMount.hostPath, "build-chain.sh")), /ENOENT/)
    await assert.rejects(access(join(pluginMount.hostPath, "host-secret.php")), /ENOENT/)
    await assert.rejects(access(join(pluginMount.hostPath, "host-secret-chain.php")), /ENOENT/)
    await assert.rejects(access(join(pluginMount.hostPath, "prefix-secret.php")), /ENOENT/)
    mountedReadonlyPath = readonlyMount.hostPath
    // This is the host path Playground's writable Node mount handler receives.
    await writeFile(readonlyMount.hostPath, Buffer.from("sandbox overwrite"))
    await writeFile(readwriteMount.hostPath, Buffer.from("sandbox overwrite"))
    return {
      serverUrl: "http://127.0.0.1:65535",
      playground: { async run() { return { text: "" } } },
      async [Symbol.asyncDispose]() {},
    }
  },
}

try {
  const pluginSource = join(root, "tracked-symlink-plugin")
  const prefixConfusionSource = join(root, "tracked-symlink-plugin-private")
  const hostSecret = join(root, "host-secret.php")
  await mkdir(join(pluginSource, "includes"), { recursive: true })
  await mkdir(join(pluginSource, "includes", "node_modules", "nested-package"), { recursive: true })
  await mkdir(join(pluginSource, "package-a", "target", "debug"), { recursive: true })
  await mkdir(prefixConfusionSource)
  await writeFile(join(pluginSource, "plugin.php"), "<?php /* Plugin Name: Tracked Symlink Fixture */\n")
  await writeFile(join(pluginSource, "includes", "runtime.php"), "<?php return 'runtime';\n")
  await writeFile(join(pluginSource, "includes", "node_modules", "nested-package", "ignored.js"), "ignored")
  await writeFile(join(pluginSource, "package-a", "target", "debug", "ignored.bin"), "ignored")
  await writeFile(join(prefixConfusionSource, "secret.php"), "<?php return 'prefix secret';\n")
  await writeFile(hostSecret, "<?php return 'host secret';\n")
  await symlink("includes/runtime.php", join(pluginSource, "runtime-link.php"))
  await symlink("runtime-link.php", join(pluginSource, "runtime-chain.php"))
  await symlink("../../../.github/build.sh", join(pluginSource, "build.sh"))
  await symlink("build.sh", join(pluginSource, "build-chain.sh"))
  await symlink("../host-secret.php", join(pluginSource, "host-secret.php"))
  await symlink("host-secret.php", join(pluginSource, "host-secret-chain.php"))
  await symlink("../tracked-symlink-plugin-private/secret.php", join(pluginSource, "prefix-secret.php"))
  await mkdir(join(pluginSource, "package-a", "vendor"), { recursive: true })
  await mkdir(join(pluginSource, "package-b", "vendor"), { recursive: true })
  await writeFile(join(pluginSource, "package-a", "package.php"), "<?php return 'package-a';\n")
  await writeFile(join(pluginSource, "package-b", "package.php"), "<?php return 'package-b';\n")
  await symlink("../../package-b", join(pluginSource, "package-a", "vendor", "package-b"))
  await symlink("../../package-a", join(pluginSource, "package-b", "vendor", "package-a"))
  await execFileAsync("git", ["init", "--quiet"], { cwd: pluginSource })
  await execFileAsync("git", ["add", "."], { cwd: pluginSource })
  const trackedSymlinks = (await execFileAsync("git", ["ls-files", "-s", "--", "*.php", "*.sh"], { cwd: pluginSource })).stdout.trim().split("\n").filter((entry) => entry.startsWith("120000 ")).map((entry) => entry.split("\t")[1]).sort()
  assert.deepEqual(trackedSymlinks, ["build-chain.sh", "build.sh", "host-secret-chain.php", "host-secret.php", "prefix-secret.php", "runtime-chain.php", "runtime-link.php"], "all fixture symlinks are tracked by Git")

  const stagingDirectoriesBefore = await readonlyStagingDirectories()
  const staging = await stageReadonlyPlaygroundMounts([
    { source: pluginSource, target: "/wordpress/wp-content/plugins/tracked-symlink-plugin", mode: "readonly" },
  ])
  const stagedPlugin = staging.mounts[0].source
  const disposableSource = join(root, "disposable")
  await mkdir(disposableSource)
  await writeFile(join(disposableSource, "plugin.php"), "disposable bytes")
  const disposable = { source: disposableSource, target: "/disposable", mode: "readonly", sourceOwnership: "run-disposable" } as const
  const mixed = await stageReadonlyPlaygroundMounts([
    disposable,
    { source: readonlySource, target: "/readonly", mode: "readonly", type: "file" },
  ])
  try {
    assert.equal(mixed.mounts[0], disposable)
    assert.notEqual(mixed.mounts[1].source, readonlySource)
    assert.equal(mixed.phaseResult.metadata?.mounts, 1)
    assert.equal((mixed.phaseResult.metadata?.preparation as { bytes?: number }).bytes, readonlyBytes.length)
  } finally {
    await mixed[Symbol.asyncDispose]()
  }
  await access(disposableSource)
  assert.match(await readFile(join(stagedPlugin, "plugin.php"), "utf8"), /Plugin Name: Tracked Symlink Fixture/, "the plugin entrypoint remains available")
  assert.equal(await readFile(join(stagedPlugin, "includes", "runtime.php"), "utf8"), "<?php return 'runtime';\n", "nested runtime files remain available")
  await assert.rejects(access(join(stagedPlugin, ".git")), /ENOENT/, "Git metadata is excluded from the staged mount")
  await assert.rejects(access(join(stagedPlugin, "includes", "node_modules")), /ENOENT/, "nested JavaScript dependencies are excluded from the staged mount")
  await assert.rejects(access(join(stagedPlugin, "package-a", "target")), /ENOENT/, "nested build outputs are excluded from the staged mount")
  assert.equal(await readFile(join(stagedPlugin, "runtime-link.php"), "utf8"), "<?php return 'runtime';\n", "a contained symlink is dereferenced into the staged mount")
  assert.equal(await readFile(join(stagedPlugin, "runtime-chain.php"), "utf8"), "<?php return 'runtime';\n", "a contained symlink chain is dereferenced into the staged mount")
  assert.equal(await readFile(join(stagedPlugin, "package-a", "vendor", "package-b", "package.php"), "utf8"), "<?php return 'package-b';\n", "a contained directory symlink is dereferenced into the staged mount")
  await assert.rejects(access(join(stagedPlugin, "package-a", "vendor", "package-b", "vendor", "package-a")), /ENOENT/, "a directory cycle stops at the repeated real directory")
  await assert.rejects(access(join(stagedPlugin, "package-b", "vendor", "package-a", "vendor", "package-b")), /ENOENT/, "both cycle directions remain bounded")
  await assert.rejects(access(join(stagedPlugin, "build.sh")), /ENOENT/, "a tracked dangling symlink is not materialized")
  await assert.rejects(access(join(stagedPlugin, "build-chain.sh")), /ENOENT/, "a chained dangling symlink is not materialized")
  await assert.rejects(access(join(stagedPlugin, "host-secret.php")), /ENOENT/, "a symlink escaping the source cannot expose a host file")
  await assert.rejects(access(join(stagedPlugin, "host-secret-chain.php")), /ENOENT/, "a chained escaping symlink cannot expose a host file")
  await assert.rejects(access(join(stagedPlugin, "prefix-secret.php")), /ENOENT/, "a sibling path sharing the source prefix remains outside containment")
  assert.deepEqual(staging.diagnostics.map((diagnostic) => ({ code: diagnostic.code, metadata: diagnostic.metadata })), [
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "build-chain.sh", reason: "dangling-target" } },
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "build.sh", reason: "dangling-target" } },
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "host-secret-chain.php", reason: "source-escape" } },
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "host-secret.php", reason: "source-escape" } },
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "package-a/vendor/package-b/vendor/package-a", reason: "directory-cycle" } },
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "package-b/vendor/package-a/vendor/package-b", reason: "directory-cycle" } },
    { code: "readonly-mount-symlink-skipped", metadata: { mountIndex: 0, mountTarget: "/wordpress/wp-content/plugins/tracked-symlink-plugin", path: "prefix-secret.php", reason: "source-escape" } },
  ], "skipped symlinks produce deterministic structured diagnostics")
  const serializedDiagnostics = JSON.stringify(staging.diagnostics)
  assert.equal(serializedDiagnostics.includes(root), false, "diagnostics do not expose absolute host paths")
  assert.equal(serializedDiagnostics.includes("../../../.github/build.sh"), false, "diagnostics do not expose dangling link targets")
  assert.equal(serializedDiagnostics.includes("../tracked-symlink-plugin-private/secret.php"), false, "diagnostics do not expose escaping link targets")
  const stagingPreparation = (staging.phaseResult.metadata as { mounts: number; skipped: number; diagnostics: MaterializationDiagnostic[]; preparation: { mode: string; reused: number; bytes: number; files: number; elapsedMs: number } })
  assert.equal(stagingPreparation.mounts, 1)
  assert.equal(stagingPreparation.skipped, 7)
  assert.deepEqual(stagingPreparation.diagnostics, staging.diagnostics, "staging evidence includes the skip diagnostics")
  assert.equal(stagingPreparation.preparation.mode, "cache-miss")
  assert.equal(stagingPreparation.preparation.reused, 0)
  assert.ok(stagingPreparation.preparation.bytes > 0 && stagingPreparation.preparation.files > 0 && stagingPreparation.preparation.elapsedMs >= 0, "staging evidence includes useful preparation metrics")
  await staging[Symbol.asyncDispose]()
  assert.deepEqual(await readonlyStagingDirectories(), stagingDirectoriesBefore, "successful staging cleanup removes its temporary root")

  const reused = await stageReadonlyPlaygroundMounts([{ source: pluginSource, target: "/wordpress/wp-content/plugins/tracked-symlink-plugin", mode: "readonly" }])
  assert.equal((reused.phaseResult.metadata as { preparation: { mode: string; reused: number } }).preparation.mode, "cache-hit", "unchanged readonly sources reuse the prepared snapshot")
  assert.equal((reused.phaseResult.metadata as { preparation: { mode: string; reused: number } }).preparation.reused, 1, "reuse evidence counts the cached mount")
  await reused[Symbol.asyncDispose]()

  const monorepo = join(root, "monorepo")
  const nestedPlugin = join(monorepo, "plugins", "myplug")
  const library = join(monorepo, "packages", "lib")
  await mkdir(nestedPlugin, { recursive: true })
  await mkdir(library, { recursive: true })
  await writeFile(join(library, "lib.php"), "<?php return 'library';\n")
  await symlink("../../packages/lib", join(nestedPlugin, "vendor-link"))
  await symlink(hostSecret, join(nestedPlugin, "escaping.php"))
  const target = "/wordpress/wp-content/plugins/myplug"
  for (const { sourceRoot, includesLibrary } of [
    { sourceRoot: undefined, includesLibrary: false },
    { sourceRoot: monorepo, includesLibrary: true },
  ]) {
    await using snapshot = await stageReadonlyPlaygroundMounts([
      { source: nestedPlugin, sourceRoot, target, mode: "readonly" },
    ])
    const staged = snapshot.mounts[0].source
    const linkedFile = join(staged, "vendor-link", "lib.php")
    if (includesLibrary) {
      assert.equal(await readFile(linkedFile, "utf8"), "<?php return 'library';\n")
    } else {
      await assert.rejects(access(linkedFile), /ENOENT/)
    }
    await assert.rejects(access(join(staged, "escaping.php")), /ENOENT/)
    assert.deepEqual(snapshot.diagnostics.map(({ code, metadata }) => ({ code, metadata })),
      (includesLibrary ? ["escaping.php"] : ["escaping.php", "vendor-link"]).map((path) => ({
        code: "readonly-mount-symlink-skipped",
        metadata: { mountIndex: 0, mountTarget: target, path, reason: "source-escape" },
      })))
  }
  await assert.rejects(stageReadonlyPlaygroundMounts([
    { source: nestedPlugin, sourceRoot: library, target, mode: "readonly" },
  ]), /sourceRoot must contain the mount source/)

  const cloneIsolationSource = join(root, "clone-isolation-source")
  await mkdir(cloneIsolationSource)
  await writeFile(join(cloneIsolationSource, "value.txt"), "canonical")
  const mutableSnapshot = await stageReadonlyPlaygroundMounts([{ source: cloneIsolationSource, target: "/clone-isolation", mode: "readonly" }])
  await writeFile(join(mutableSnapshot.mounts[0].source, "value.txt"), "sandbox mutation")
  await mutableSnapshot[Symbol.asyncDispose]()
  const cleanSnapshot = await stageReadonlyPlaygroundMounts([{ source: cloneIsolationSource, target: "/clone-isolation", mode: "readonly" }])
  assert.equal(await readFile(join(cleanSnapshot.mounts[0].source, "value.txt"), "utf8"), "canonical", "a writable sandbox clone cannot mutate the reusable readonly snapshot")
  await cleanSnapshot[Symbol.asyncDispose]()

  const changingSource = join(root, "changing-source")
  await mkdir(changingSource)
  await writeFile(join(changingSource, "value.txt"), "first")
  const beforeChange = await stageReadonlyPlaygroundMounts([{ source: changingSource, target: "/changing", mode: "readonly" }])
  await writeFile(join(changingSource, "value.txt"), "second")
  assert.equal(await readFile(join(beforeChange.mounts[0].source, "value.txt"), "utf8"), "first", "an active readonly snapshot remains isolated from source mutation")
  const afterChange = await stageReadonlyPlaygroundMounts([{ source: changingSource, target: "/changing", mode: "readonly" }])
  assert.equal((afterChange.phaseResult.metadata as { preparation: { mode: string } }).preparation.mode, "cache-miss", "a source generation change invalidates the prepared snapshot")
  assert.equal(await readFile(join(afterChange.mounts[0].source, "value.txt"), "utf8"), "second")
  await beforeChange[Symbol.asyncDispose]()
  await afterChange[Symbol.asyncDispose]()

  const concurrentSource = join(root, "concurrent-source")
  await mkdir(concurrentSource)
  await writeFile(join(concurrentSource, "value.txt"), "concurrent")
  const concurrent = await Promise.all(Array.from({ length: 4 }, () => stageReadonlyPlaygroundMounts([{ source: concurrentSource, target: "/concurrent", mode: "readonly" }])))
  assert.equal(concurrent.filter((entry) => (entry.phaseResult.metadata as { preparation: { mode: string } }).preparation.mode === "cache-miss").length, 1, "concurrent preparation creates exactly one cache snapshot")
  assert.ok((await Promise.all(concurrent.map(async (entry) => await readFile(join(entry.mounts[0].source, "value.txt"), "utf8") === "concurrent"))).every(Boolean), "concurrent snapshots are complete")
  await Promise.all(concurrent.map((entry) => entry[Symbol.asyncDispose]()))

  await assertConcurrentSourceChurn(root)
  await assertContentChangeRetries(root)

  const parallelSources = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
    const source = join(root, `parallel-source-${index}`)
    await mkdir(source)
    await writeFile(join(source, "value.txt"), `parallel-${index}`)
    return source
  }))
  const parallel = await stageReadonlyPlaygroundMounts(parallelSources.map((source, index) => ({ source, target: `/parallel-${index}`, mode: "readonly" })))
  assert.ok((await Promise.all(parallel.mounts.map(async (mount, index) => await readFile(join(mount.source, "value.txt"), "utf8") === `parallel-${index}`))).every(Boolean), "parallel unique snapshots survive cache retention")
  await parallel[Symbol.asyncDispose]()

  const nestedParent = join(root, "nested-parent")
  const nestedOverlay = join(root, "nested-overlay")
  await mkdir(nestedParent)
  await writeFile(join(nestedParent, "config.php"), "parent")
  await writeFile(nestedOverlay, "overlay")
  const nested = await stageReadonlyPlaygroundMounts([
    { source: nestedParent, target: "/nested", mode: "readonly" },
    { source: nestedOverlay, target: "/nested/config.php", mode: "readonly", type: "file" },
  ])
  assert.equal(await readFile(join(nested.mounts[0].source, "config.php"), "utf8"), "parent", "parent readonly staging retains its source for nested overlays")
  assert.equal(await readFile(nested.mounts[1].source, "utf8"), "overlay", "nested readonly overlay retains its independent source")
  await nested[Symbol.asyncDispose]()

  await assert.rejects(stageReadonlyPlaygroundMounts([
    { source: pluginSource, target: "/wordpress/wp-content/plugins/tracked-symlink-plugin", mode: "readonly" },
    { source: join(root, "missing-plugin"), target: "/wordpress/wp-content/plugins/missing-plugin", mode: "readonly" },
  ]), /ENOENT/)
  assert.deepEqual(await readonlyStagingDirectories(), stagingDirectoriesBefore, "failed staging cleanup removes its partially populated temporary root")

  const beforeReadonlyHash = sha256(await readFile(readonlySource))
  const server = await startPlaygroundCliServer(spec, [
    { type: "file", source: readonlySource, target: "/readonly", mode: "readonly" },
    { type: "file", source: readwriteSource, target: "/readwrite", mode: "readwrite" },
    { type: "file", source: wpConfigSource, target: "/wordpress/wp-config.php", mode: "readonly", phase: "pre-install" },
    { type: "directory", source: pluginSource, target: "/wordpress/wp-content/plugins/tracked-symlink-plugin", mode: "readonly" },
  ], { cliModule, onProgress: (event) => startupProgress.push(event) })

  assert.equal(sha256(await readFile(readonlySource)), beforeReadonlyHash, "readonly source bytes must survive a sandbox overwrite")
  assert.deepEqual(await readFile(readwriteSource), Buffer.from("sandbox overwrite"), "readwrite mounts must retain host-write behavior")
  assert.notEqual(mountedReadonlyPath, readonlySource, "readonly mounts must use a private staged path")
  const mountMaterialization = startupProgress.find((event) => event.phase === "preview:materializing-mounts")?.detail?.materialization
  const startupMetadata = (mountMaterialization as { metadata?: { mounts?: number; skipped?: number; diagnostics?: MaterializationDiagnostic[]; preparation?: { mode?: string; bytes?: number; files?: number } } })?.metadata
  assert.equal(startupMetadata?.mounts, 3, "startup progress retains readonly mount count")
  assert.equal(startupMetadata?.skipped, 7, "startup progress retains symlink skip count")
  assert.deepEqual(startupMetadata?.diagnostics, staging.diagnostics.map((diagnostic) => ({ ...diagnostic, metadata: { ...diagnostic.metadata, mountIndex: 3 } })), "startup progress retains structured symlink skip evidence")
  assert.ok(startupMetadata?.preparation?.mode, "startup progress reports readonly preparation mode")
  assert.ok((startupMetadata?.preparation?.bytes ?? 0) > 0 && (startupMetadata?.preparation?.files ?? 0) > 0, "startup progress reports staging metrics")

  await server[Symbol.asyncDispose]()
  await assert.rejects(access(mountedReadonlyPath), /ENOENT/, "readonly mount staging must be removed with the runtime")
} finally {
  await rm(root, { recursive: true, force: true })
}

// Interpose on the source copy to put mutations between the generation scans,
// without relying on filesystem watch delivery or how long the copy takes.
async function withSourceCopyObserver(path: string, afterCopy: () => Promise<void>, run: () => Promise<void>): Promise<void> {
  const copy = fs.cp
  fs.cp = async (source, destination, options) => {
    await copy(source, destination, options)
    if (source === path) await afterCopy()
  }
  syncBuiltinESMExports()
  try {
    await run()
  } finally {
    fs.cp = copy
    syncBuiltinESMExports()
  }
}

async function assertConcurrentSourceChurn(root: string): Promise<void> {
  const source = join(root, "metadata-churn")
  const directory = join(source, "nested")
  const file = join(directory, "value.txt")
  await mkdir(directory, { recursive: true })
  await writeFile(file, "stable")
  // Node's utimes cannot round-trip an arbitrary nanosecond mtime through Date.
  const timestamp = new Date("2025-01-01T00:00:00Z")
  await fs.utimes(file, timestamp, timestamp)
  await writeFile(join(directory, "composer.lock"), "dependency lockfiles are inputs")
  await mkdir(join(directory, ".phpunit.cache"))
  await writeFile(join(directory, ".phpunit.cache", "test-results"), "runtime cache")
  const mounts = [{ source, target: "/metadata-churn", mode: "readonly" }] as const
  let copies = 0
  await withSourceCopyObserver(file, async () => {
    copies++
    await execFileAsync(process.execPath, ["-e", `
      const { statSync, utimesSync, writeFileSync, unlinkSync } = require("node:fs");
      const [file, scratch] = process.argv.slice(1);
      utimesSync(file, new Date(0), statSync(file).mtime);
      writeFileSync(scratch, "temporary PHPUnit results");
      unlinkSync(scratch);
      // Leave a new result cache present for the verification scan as well.
      writeFileSync(scratch, "runtime output");
    `, file, join(directory, ".phpunit.result.cache")])
  }, async () => {
    const results = await Promise.allSettled(Array.from({ length: 2 }, () => stageReadonlyPlaygroundMounts([...mounts])))
    try {
      for (const result of results) {
        if (result.status === "rejected") throw result.reason
        const staged = join(result.value.mounts[0].source, "nested")
        assert.equal(await readFile(join(staged, "value.txt"), "utf8"), "stable")
        assert.equal(await readFile(join(staged, "composer.lock"), "utf8"), "dependency lockfiles are inputs")
        await assert.rejects(access(join(staged, ".phpunit.result.cache")), /ENOENT/)
        await assert.rejects(access(join(staged, ".phpunit.cache")), /ENOENT/)
      }
      assert.equal(copies, 1, "metadata and PHPUnit scratch churn still allow both runs to share one preparation")
    } finally {
      await Promise.all(results.flatMap((result) => result.status === "fulfilled" ? [result.value[Symbol.asyncDispose]()] : []))
    }
  })
}

async function assertContentChangeRetries(root: string): Promise<void> {
  const source = join(root, "content-churn")
  const file = join(source, "value.txt")
  const mounts = [{ source, target: "/content-churn", mode: "readonly" }] as const
  await mkdir(source)
  await writeFile(file, "old")
  let copies = 0
  await withSourceCopyObserver(file, async () => {
    if (++copies === 1) await writeFile(file, "new generation")
  }, async () => {
    await using staged = await stageReadonlyPlaygroundMounts([...mounts])
    assert.equal(copies, 2, "the changed generation is copied on a fresh attempt")
    assert.equal(await readFile(join(staged.mounts[0].source, "value.txt"), "utf8"), "new generation")
    assert.equal((staged.phaseResult.metadata?.preparation as { bytes: number }).bytes, "new generation".length)
  })

  await writeFile(file, "continually rewritten")
  copies = 0
  await withSourceCopyObserver(file, async () => {
    await writeFile(file, "x".repeat(++copies))
  }, async () => {
    await assert.rejects(stageReadonlyPlaygroundMounts([...mounts]), /changed while preparing snapshot after 3 attempts: \/content-churn .*changed paths: "value\.txt"/)
    assert.equal(copies, 3, "persistent rewrites stop after the bounded attempts")
  })
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

async function readonlyStagingDirectories(): Promise<string[]> {
  return (await readdir(tmpdir())).filter((entry) => entry.startsWith("wp-codebox-readonly-mounts-")).sort()
}

console.log("playground readonly mount isolation ok")
