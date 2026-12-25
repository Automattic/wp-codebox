import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

import { BUNDLED_MDI_NATIVE_ARCHIVE_PATH } from "../packages/cli/src/mdi-native-archive.ts"
import { WP_CLI_PHAR } from "../packages/runtime-playground/src/wp-cli-phar-source.ts"
import { normalizeReleasePlatform, releaseTargetMatchesHost } from "../scripts/lib/release-target.ts"
import { sharpRuntimePackageNames } from "../scripts/lib/materialize-sharp-release-runtime.ts"

const execFileAsync = promisify(execFile)
const repositoryRoot = resolve(import.meta.dirname, "..")
const pluginRoot = "packages/wordpress-plugin"
const pluginArtifact = "packages/wordpress-plugin/dist/wp-codebox.zip"

const homeboy = JSON.parse(await readFile(resolve(repositoryRoot, "homeboy.json"), "utf8"))
assert.deepEqual(homeboy.release?.package_coverage, [{
  artifact: pluginArtifact,
  artifact_match: "exact",
  source_roots: [pluginRoot],
  archive_root: "wp-codebox",
}])
assert.deepEqual(homeboy.extensions?.nodejs, { settings: { release_package_script: "release:package" } }, "the Node release provider must receive the project artifact manifest setting")
assert.deepEqual(homeboy.scripts?.build, ["npm run package:wordpress-plugin"], "component builds retain singular WordPress deploy-artifact ownership")
assert.deepEqual(homeboy.scripts?.test, [
  "npm run test:all",
  "npm run test:release-target",
  "npm run test:sharp-release-runtime",
  "npm run test:prepare-declaration-rebuild",
  "npm run test:release-package-coverage",
])

await execFileAsync("npm", ["run", "build"], { cwd: repositoryRoot, maxBuffer: 1024 * 1024 * 10 })
const releasePlatform = normalizeReleasePlatform(process.platform)
const releaseArch = process.arch
const staleDistPath = resolve(repositoryRoot, "packages/runtime-playground/dist/mount-materialization.js")
const currentDist = await readFile(staleDistPath)
await writeFile(staleDistPath, "export const staleBuild = true\n")

let stdout = ""
try {
  ({ stdout } = await execFileAsync("npm", ["run", "package:wordpress-plugin"], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      WP_CODEBOX_RELEASE_PLATFORM: releasePlatform,
      WP_CODEBOX_RELEASE_ARCH: releaseArch,
    },
    maxBuffer: 1024 * 1024 * 20,
  }))
} finally {
  await writeFile(staleDistPath, currentDist)
}
const artifactManifest = stdout.split("\n").find((line) => line.startsWith('[{"path":'))
assert.ok(artifactManifest, "production package command did not emit its artifact manifest")
const artifacts = JSON.parse(artifactManifest)
assert.equal(artifacts.length, 2, "release package emitted unexpected artifacts")
assert.deepEqual(artifacts.filter((artifact: { type: string }) => artifact.type === "wordpress-plugin-zip"), [
  { path: pluginArtifact, type: "wordpress-plugin-zip" },
])
const cliArtifacts = artifacts.filter((artifact: { type: string }) => artifact.type === "node-cli-tarball")
assert.equal(cliArtifacts.length, 1, "release package must emit exactly one CLI tarball")
const cliArtifact = cliArtifacts[0] as { path: string, platform: string }
assert.match(cliArtifact.path, /^dist\/wp-codebox-cli-[^/]+\.tar\.gz$/)
assert.match(cliArtifact.platform, /^[a-z0-9]+-[a-z0-9]+$/)
assert.equal(cliArtifact.path, `dist/wp-codebox-cli-${cliArtifact.platform}.tar.gz`)
const canExecuteReleaseTarget = releaseTargetMatchesHost(cliArtifact.platform, process.platform, process.arch)
if (!canExecuteReleaseTarget) {
  console.log(`Skipping packaged CLI execution because release target ${cliArtifact.platform} does not match host ${process.platform}-${process.arch}.`)
}

const { stdout: tracked } = await execFileAsync("git", ["ls-files", "-z", "--", `${pluginRoot}/**`], { cwd: repositoryRoot })
const mappedFiles = tracked
  .split("\0")
  .filter(Boolean)
  .filter((path) => /\.(php|inc|phtml|js|mjs|cjs|css|json)$/.test(path))
  .filter((path) => !path.endsWith("/package.json"))
  .map((path) => `wp-codebox/${path.slice(pluginRoot.length + 1)}`)
assert.ok(mappedFiles.length > 0, "plugin source root has no mapped tracked runtime files")

const { stdout: zipEntries } = await execFileAsync("unzip", ["-Z1", pluginArtifact], {
  cwd: repositoryRoot,
  maxBuffer: 1024 * 1024 * 20,
})
const archiveEntries = new Set(zipEntries.trim().split("\n"))
for (const path of mappedFiles) {
  assert.ok(archiveEntries.has(path), `${pluginArtifact} is missing mapped tracked file ${path}`)
}

assert.equal(archiveEntries.has("wp-codebox/package.json"), false, "package metadata is intentionally excluded from the plugin archive")

const { stdout: tarEntries } = await execFileAsync("tar", ["-tzf", cliArtifact.path], {
  cwd: repositoryRoot,
  maxBuffer: 1024 * 1024 * 20,
})
assert.ok(tarEntries.split("\n").some((path) => path === "wp-codebox-cli/"), "CLI tarball root changed")

const extractionRoot = await mkdtemp(join(tmpdir(), "wp-codebox-release-coverage-"))
try {
  const pluginExtraction = join(extractionRoot, "plugin")
  const cliExtraction = join(extractionRoot, "cli")
  await mkdir(pluginExtraction, { recursive: true })
  await mkdir(cliExtraction, { recursive: true })
  await execFileAsync("unzip", ["-q", resolve(repositoryRoot, pluginArtifact), "-d", pluginExtraction])
  await execFileAsync("tar", ["-xzf", resolve(repositoryRoot, cliArtifact.path), "-C", cliExtraction])

  const pluginCliRoot = join(pluginExtraction, "wp-codebox", "vendor", "wp-codebox-cli")
  const tarCliRoot = join(cliExtraction, "wp-codebox-cli")
  for (const root of [pluginCliRoot, tarCliRoot]) {
    const mdiArchive = resolve(root, "packages", "cli", "dist", BUNDLED_MDI_NATIVE_ARCHIVE_PATH)
    const mdiProvenance = JSON.parse(await readFile(join(dirname(mdiArchive), "provenance.json"), "utf8"))
    assert.equal(createHash("sha256").update(await readFile(mdiArchive)).digest("hex"), mdiProvenance.sha256, "packaged MDI archive must match its provenance")
    for (const packagePath of ["packages/runtime-playground", "node_modules/@automattic/wp-codebox-playground"]) {
      await assertBundledWpCliPhar(join(root, packagePath))
    }
    for (const version of ["8-3", "8-4"]) {
      await assert.rejects(lstat(join(root, "runtime-overlays", `php-wasm-node-${version}`)), { code: "ENOENT" }, "packaged CLI must not duplicate relocated PHP-WASM overlays")
    }
    const cliBuildProvenance = JSON.parse(await readFile(join(root, "packages", "cli", "dist", "cli-build-provenance.json"), "utf8"))
    assert.equal(cliBuildProvenance.schema, "wp-codebox/cli-build-provenance/v1")
    assert.equal(cliBuildProvenance.package.version, JSON.parse(await readFile(join(root, "packages", "cli", "package.json"), "utf8")).version)
    assert.match(cliBuildProvenance.source.sha256, /^[a-f0-9]{64}$/)
    assert.match(cliBuildProvenance.dist.sha256, /^[a-f0-9]{64}$/)
    const browserProvenance = JSON.parse(await readFile(join(root, "browser-provenance.json"), "utf8"))
    assert.equal(browserProvenance.schema, "wp-codebox/playwright-browser-provenance/v1")
    assert.equal(browserProvenance.playwrightVersion, "1.65.2")
    assert.equal(browserProvenance.chromiumRevision, "1255")
    assert.equal(browserProvenance.chromiumVersion, "159.0.8154.6")
    assert.equal(browserProvenance.platform, releasePlatform)
    assert.equal(browserProvenance.arch, releaseArch)
    assert.equal(browserProvenance.dependencyManifestSha256, createHash("sha256").update(await readFile(join(root, "npm-shrinkwrap.json"))).digest("hex"))
    for (const packageName of ["wp-codebox-cli", "wp-codebox-core", "wp-codebox-playground"]) {
      const packagePath = join(root, "node_modules", "@automattic", packageName)
      const packageStat = await lstat(packagePath)
      assert.equal(packageStat.isDirectory(), true, `${packagePath} must be a materialized directory`)
      assert.equal(packageStat.isSymbolicLink(), false, `${packagePath} must not depend on archive symlinks`)
      await lstat(join(packagePath, "package.json"))
    }
    await assertPinnedPhpWasmOverlay(root, join(root, "php-wasm-overlay-provenance.json"), false, "8-3")
    await assertPinnedPhpWasmOverlay(root, join(root, "php-wasm-node-8-4-overlay-provenance.json"), false, "8-4")
    const cliEntrypoint = join(root, "packages", "cli", "dist", "index.js")
    assert.equal((await lstat(cliEntrypoint)).mode & 0o777, 0o755, `${cliEntrypoint} must be executable after extraction`)
    assert.deepEqual(
      (await readdir(join(root, "node_modules", "@img"))).filter((name) => name.startsWith("sharp-")).sort(),
      sharpRuntimePackageNames(releasePlatform, releaseArch).map((packageName) => packageName.slice("@img/".length)).sort(),
      "release package must contain only the Sharp native runtime for its declared target",
    )
    let version = ""
    if (canExecuteReleaseTarget) {
      await execFileAsync(process.execPath, ["--input-type=module", "--eval", "await import('sharp')"], { cwd: root })
      const cliVersion = await execFileAsync(process.execPath, [cliEntrypoint, "--version"])
      version = cliVersion.stdout
      assert.match(version, /^\d+\.\d+\.\d+\s*$/)
      await execFileAsync(process.execPath, [cliEntrypoint, "commands"])
      await assertCliStartsWithoutSharpRuntime(root, cliEntrypoint)
    }
    const descriptorModule = await import(pathToFileURL(join(root, "packages", "runtime-core", "dist", "runtime-contract-manifest.js")).href) as { runtimeDescriptor(): { capabilities: string[]; packageCapabilities: string[]; runtimeServices: { nativeMariaDb: { status: string } }; contractManifest: { capabilities: { runtimeServices: { packageCapabilities: string[] } } } } }
    const descriptor = descriptorModule.runtimeDescriptor()
    assert.equal(descriptor.capabilities.includes("runtime-service:mysql:native:mariadb"), false, "package support must not claim unknown host readiness")
    assert.ok(descriptor.packageCapabilities.includes("runtime-service:mysql:native:mariadb"), "packaged descriptor must declare native MariaDB package support")
    assert.equal(descriptor.runtimeServices.nativeMariaDb.status, "unknown")
    assert.deepEqual(descriptor.contractManifest.capabilities.runtimeServices.packageCapabilities, ["runtime-service:mysql:native:mariadb"])

    if (canExecuteReleaseTarget) {
      const wrapper = join(root, "bin", "wp-codebox")
      const { stdout: wrapperVersion } = await execFileAsync(wrapper, ["--version"], {
        env: { ...process.env, WP_CODEBOX_NODE_BIN: "" },
      })
      assert.equal(wrapperVersion, version, "wrapper must fall back to host Node when bundled Node is incompatible")
    }

    await assertPackagedReadonlyMaterialization(root)
  }
} finally {
  await rm(extractionRoot, { recursive: true, force: true })
}

const rootPackage = JSON.parse(await readFile(resolve(repositoryRoot, "package.json"), "utf8"))
assert.equal(rootPackage.scripts.postinstall, "node scripts/apply-development-patches.mjs")
assert.ok(rootPackage.files.includes("scripts/apply-development-patches.mjs"))
assert.ok(rootPackage.files.includes("patches"))
assert.equal(rootPackage.dependencies["patch-package"], "^8.0.1")

const lifecycleRoot = await mkdtemp(join(tmpdir(), "wp-codebox-production-lifecycle-"))
try {
  const lifecycleScript = resolve(repositoryRoot, "scripts", "apply-development-patches.mjs")
  const packedLifecycleScript = join(lifecycleRoot, "scripts", "apply-development-patches.mjs")
  await mkdir(join(lifecycleRoot, "scripts"), { recursive: true })
  await cp(lifecycleScript, packedLifecycleScript)
  const { stdout: lifecycleOutput } = await execFileAsync(process.execPath, [packedLifecycleScript], { cwd: lifecycleRoot })
  assert.equal(lifecycleOutput, "Skipping development patches in the production package.\n")
} finally {
  await rm(lifecycleRoot, { recursive: true, force: true })
}

const consumerRoot = await mkdtemp(join(tmpdir(), "wp-codebox-consumer-install-"))
try {
  const packRoot = join(consumerRoot, "pack")
  const installRoot = join(consumerRoot, "install")
  await mkdir(packRoot, { recursive: true })
  const { stdout: packOutput } = await execFileAsync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packRoot], {
    cwd: repositoryRoot,
    maxBuffer: 1024 * 1024 * 20,
  })
  const [packed] = JSON.parse(packOutput) as Array<{ filename: string }>
  const packedTarball = join(packRoot, packed.filename)
  const { stdout: packedEntries } = await execFileAsync("tar", ["-tzf", packedTarball])
  assert.ok(packedEntries.split("\n").includes("package/npm-shrinkwrap.json"), "npm package must include its deterministic dependency manifest")
  await execFileAsync("npm", ["install", "--global", "--prefix", installRoot, packedTarball, "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: consumerRoot,
    maxBuffer: 1024 * 1024 * 20,
  })
  const installedPackage = join(installRoot, "lib", "node_modules", "wp-codebox-workspace")
  const pinnedPhpWasm = join(installedPackage, "node_modules", "@php-wasm", "node-8-3")
  assert.equal((await stat(pinnedPhpWasm)).isDirectory(), true, "consumer install must materialize the pinned php-wasm overlay")
  assert.ok((await realpath(pinnedPhpWasm)).startsWith(`${await realpath(installedPackage)}/`), "installed php-wasm overlay must resolve inside the consumer package")
  assert.equal(JSON.parse(await readFile(join(pinnedPhpWasm, "package.json"), "utf8")).version, "3.1.46")
  await assertPinnedPhpWasmOverlay(installedPackage, join(installedPackage, "runtime-overlays", "provenance.json"), true)
  await assertPinnedPhpWasmOverlay(installedPackage, join(installedPackage, "runtime-overlays", "provenance-8-4.json"), true, "8-4")
  await assertBundledWpCliPhar(join(installedPackage, "packages", "runtime-playground"))
  const installedCli = join(installRoot, "bin", "wp-codebox")
  const { stdout: installedVersion } = await execFileAsync(installedCli, ["--version"])
  assert.match(installedVersion, /^\d+\.\d+\.\d+\s*$/)
  await execFileAsync(installedCli, ["commands"])
} finally {
  await rm(consumerRoot, { recursive: true, force: true })
}

console.log("release package coverage passed")

async function assertBundledWpCliPhar(playgroundPackage: string): Promise<void> {
  const phar = await readFile(join(playgroundPackage, "wp-cli", "wp-cli.phar"))
  assert.equal(createHash("sha256").update(phar).digest("hex"), WP_CLI_PHAR.sha256, "packaged wp-cli.phar must match its pin")
}

async function assertCliStartsWithoutSharpRuntime(root: string, cliEntrypoint: string): Promise<void> {
  const nativePackages = sharpRuntimePackageNames(releasePlatform, releaseArch)
  const disabledPackages: string[] = []
  try {
    for (const packageName of nativePackages) {
      const packagePath = join(root, "node_modules", ...packageName.split("/"))
      await rename(packagePath, `${packagePath}.disabled`)
      disabledPackages.push(packagePath)
    }
    await execFileAsync(process.execPath, [cliEntrypoint, "--version"])
    await execFileAsync(process.execPath, [cliEntrypoint, "commands"])
  } finally {
    for (const packagePath of disabledPackages.reverse()) {
      await rename(`${packagePath}.disabled`, packagePath)
    }
  }
}

async function assertPinnedPhpWasmOverlay(root: string, provenancePath: string, allowInternalSymlink = false, phpVersion = "8-3"): Promise<void> {
  const overlay = join(root, "node_modules", "@php-wasm", `node-${phpVersion}`)
  const overlayStat = await lstat(overlay)
  if (!allowInternalSymlink) {
    assert.equal(overlayStat.isDirectory(), true, "pinned php-wasm overlay must be a materialized directory")
    assert.equal(overlayStat.isSymbolicLink(), false, "release artifacts must not retain a staging symlink")
    await assert.rejects(lstat(join(overlay, "node_modules")), { code: "ENOENT" }, "release artifacts must not contain overlay-local dependencies")
  }
  const provenance = JSON.parse(await readFile(provenancePath, "utf8")) as { artifact?: { tree_sha256?: string } }
  assert.equal(await digestDirectory(overlay), provenance.artifact?.tree_sha256, "pinned php-wasm overlay does not match provenance")
  assert.ok(Object.keys(await import(pathToFileURL(join(overlay, "index.js")).href)).length > 0, "pinned php-wasm overlay must be importable")
}

async function digestDirectory(root: string): Promise<string> {
  const files: string[] = []
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory() && entry.name === "node_modules") continue
      if (entry.isDirectory()) await walk(path)
      else files.push(path)
    }
  }
  await walk(root)
  const hash = createHash("sha256")
  for (const path of files.sort()) {
    hash.update(relative(root, path).split("\\").join("/"))
    hash.update("\0")
    hash.update(await readFile(path))
    hash.update("\0")
  }
  return hash.digest("hex")
}

async function assertPackagedReadonlyMaterialization(root: string): Promise<void> {
  const modulePath = join(root, "packages", "runtime-playground", "dist", "mount-materialization.js")
  const runtime = await import(pathToFileURL(modulePath).href) as {
    stageReadonlyPlaygroundMounts(mounts: Array<Record<string, unknown>>): Promise<{
      mounts: Array<{ source: string }>
      [Symbol.asyncDispose](): Promise<void>
    }>
  }
  assert.equal(typeof runtime.stageReadonlyPlaygroundMounts, "function", "packaged dist must contain readonly mount isolation")

  const fixtureRoot = await mkdtemp(join(tmpdir(), "wp-codebox-packaged-readonly-"))
  const readonlySource = join(fixtureRoot, "font.woff2")
  const readonlyBytes = Buffer.from("774f4632000100000000108000120000", "hex")
  try {
    await writeFile(readonlySource, readonlyBytes)

    const staging = await runtime.stageReadonlyPlaygroundMounts([{
      type: "file",
      source: readonlySource,
      target: "/wordpress/wp-content/themes/example/font.woff2",
      mode: "readonly",
    }])
    try {
      await writeFile(staging.mounts[0].source, Buffer.from("sandbox overwrite"))
      assert.deepEqual(await readFile(readonlySource), readonlyBytes, "packaged readonly staging must isolate host bytes")
    } finally {
      await staging[Symbol.asyncDispose]()
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
}
