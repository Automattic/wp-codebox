import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const themesRoot = "/wordpress/wp-content/themes"

// A theme under test must be active before WordPress loads, so core includes its
// functions.php itself: https://github.com/Automattic/wp-codebox/issues/2709
test("wordpress.phpunit runs a theme as the component under test", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wp-codebox-phpunit-theme-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // Runs write result logs into the mounted theme, so mount a copy.
  const fixtures = join(root, "fixtures")
  cpSync("tests/fixtures/phpunit-theme-component", fixtures, { recursive: true })
  const harness = join(root, "harness")
  cpSync("tests/fixtures/phpunit-playground-harness", harness, { recursive: true })
  const install = spawnSync("composer", ["install", "--no-interaction", "--prefer-dist"], { cwd: harness, encoding: "utf8", timeout: 300_000 })
  if (install.error && "code" in install.error && install.error.code === "ENOENT") return t.skip("Composer is unavailable")
  assert.ifError(install.error)
  const installOutput = install.stdout + install.stderr
  if (install.status !== 0 && /curl error (?:5|6|7|28|35|60)\b|network is unreachable|could not resolve host|connection timed out/i.test(installOutput)) {
    return t.skip("Composer network access is unavailable")
  }
  assert.equal(install.status, 0, installOutput)

  const cli = (...args: string[]) => new Promise<{ status: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, ["packages/cli/dist/index.js", ...args], { timeout: 300_000 })
    let output = ""
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { output += chunk })
    child.on("error", fail)
    child.on("close", (status) => done({ status, output }))
  })
  async function run(name: string, slug: string, options: { mounts?: unknown[]; [key: string]: unknown }) {
    const optionsPath = join(root, `${name}.options.json`)
    const recipe = join(root, `${name}.recipe.json`)
    const artifacts = join(root, `${name}-artifacts`)
    writeFileSync(optionsPath, JSON.stringify({
      componentType: "theme",
      pluginSlug: slug,
      pluginSource: join(fixtures, slug),
      phpVersion: "8.3",
      ...options,
      mounts: [{ source: join(harness, "vendor"), target: "/wp-codebox-vendor", mode: "readonly" }, ...(options.mounts ?? [])],
    }))
    const build = await cli("recipe", "build", "phpunit", "--options", optionsPath, "--output", recipe)
    assert.equal(build.status, 0, build.output)
    const result = await cli("recipe-run", "--recipe", recipe, "--artifacts", artifacts, "--json")
    return { ...result, artifacts }
  }
  function assertPassed(result: Awaited<ReturnType<typeof run>>, total: number) {
    assert.equal(result.status, 0, result.output)
    const latest = JSON.parse(readFileSync(join(result.artifacts, "latest-runtime.json"), "utf8"))
    const log = readFileSync(join(result.artifacts, latest.paths.runtimeDirectory, "files/phpunit/.wp-codebox-result.txt"), "utf8")
    const summary = JSON.parse(log.match(/^WP_CODEBOX_PHPUNIT_RESULT:(.+)$/m)?.[1] ?? "null")
    assert.ok(summary, result.output)
    assert.deepEqual([summary.status, summary.total, summary.failures, summary.errors, summary.skipped], ["passed", total, 0, 0, 0], result.output)
  }
  const dependency = {
    extra_plugins: [{ source: join(fixtures, "fixture-dependency"), slug: "fixture-dependency", pluginFile: "fixture-dependency/fixture-dependency.php" }],
    dependencyMounts: ["/wordpress/wp-content/plugins/fixture-dependency"],
    phpunitArgs: ["--testsuite", "theme"],
  }
  const parent = { source: join(fixtures, "fixture-theme"), target: `${themesRoot}/fixture-theme` }

  await t.test("single site", async () => {
    assertPassed(await run("single", "fixture-theme", { ...dependency, env: { FIXTURE_MULTISITE: "0" } }), 5)
  })
  await t.test("multisite", async () => {
    assertPassed(await run("multisite", "fixture-theme", { ...dependency, multisite: true, env: { FIXTURE_MULTISITE: "1" } }), 5)
  })
  await t.test("filter", async () => {
    assertPassed(await run("filter", "fixture-theme", { phpunitArgs: ["--testsuite", "theme", "--filter", "test_template_part_renders"] }), 1)
  })
  await t.test("child theme with its parent on multisite", async () => {
    assertPassed(await run("child", "fixture-child", { multisite: true, mounts: [parent] }), 3)
  })
  await t.test("child theme without its parent", async () => {
    const result = await run("orphan", "fixture-child", {})
    assert.notEqual(result.status, 0, result.output)
    assert.ok(result.output.includes("fixture-child"), result.output)
    assert.match(result.output, /Parent theme \\*"fixture-theme\\*" of child theme \\*"fixture-child\\*" is missing/)
  })
})
