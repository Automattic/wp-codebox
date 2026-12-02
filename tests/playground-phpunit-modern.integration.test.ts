import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const pluginSlug = "modern-phpunit"
const sandboxPlugin = `/wordpress/wp-content/plugins/${pluginSlug}`
const projectAutoloadFile = `${sandboxPlugin}/vendor/autoload.php`
const cli = "packages/cli/dist/index.js"

function run(command: string, args: string[], cwd?: string) {
  return spawnSync(command, args, { cwd, encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
}

test("project recipes run and list tests with Composer-installed PHPUnit 11", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wp-codebox-phpunit-modern-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const plugin = join(root, pluginSlug)
  mkdirSync(join(plugin, "tests"), { recursive: true })
  writeFileSync(join(plugin, "composer.json"), JSON.stringify({
    require: { "phpunit/phpunit": "^11", "wp-phpunit/wp-phpunit": "^6.8" },
    config: { platform: { php: "8.3.0" } },
  }))
  const install = run("composer", ["install", "--no-interaction", "--prefer-dist"], plugin)
  if (install.error?.code === "ENOENT") {
    return t.skip("Composer is unavailable; cannot install the real PHPUnit 11 fixture")
  }
  const installOutput = install.stdout + install.stderr
  if (install.status !== 0 && /curl error (?:5|6|7|28|35|60)\b|network is unreachable|network disabled|could not resolve host|connection timed out/i.test(installOutput)) {
    return t.skip("Composer network access is unavailable; cannot install the real PHPUnit 11 fixture")
  }
  assert.ifError(install.error)
  assert.equal(install.status, 0, installOutput)

  writeFileSync(join(plugin, `${pluginSlug}.php`), "<?php\n/** Plugin Name: PHPUnit 11 Fixture */\n")
  writeFileSync(join(plugin, "tests", "bootstrap.php"), `<?php
PHPUnit\\Runner\\Version::id();
require getenv('WP_TESTS_DIR') . '/includes/functions.php';
`)
  writeFileSync(join(plugin, "phpunit.xml.dist"), `<phpunit bootstrap="tests/bootstrap.php">
  <testsuites><testsuite name="fixture"><directory>tests</directory></testsuite></testsuites>
</phpunit>
`)
  writeFileSync(join(plugin, "tests", "PassingTest.php"), `<?php
final class PassingTest extends PHPUnit\\Framework\\TestCase {
    public function testPass(): void {
        self::assertTrue(function_exists('tests_add_filter'));
    }
}
`)
  writeFileSync(join(plugin, "tests", "FailingTest.php"), `<?php
final class FailingTest extends PHPUnit\\Framework\\TestCase {
    public function testFail(): void {
        self::assertTrue(false);
    }
}
`)

  function runRecipe(name: string, options: { phpunitArgs?: string[]; changedTestFiles?: string[]; selectedTestFile?: string }, expectedExit: number) {
    const optionsPath = join(root, `${name}-options.json`)
    const recipe = join(root, `${name}.json`)
    const artifacts = join(root, `${name}-artifacts`)
    writeFileSync(optionsPath, JSON.stringify({
      pluginSlug,
      pluginSource: plugin,
      bootstrapMode: "project",
      phpVersion: "8.3",
      autoloadFile: "",
      projectAutoloadFile,
      testsDir: `${sandboxPlugin}/vendor/wp-phpunit/wp-phpunit`,
      ...options,
    }))
    const build = run(process.execPath, [cli, "recipe", "build", "phpunit", "--options", optionsPath, "--output", recipe])
    assert.ifError(build.error)
    assert.equal(build.status, 0, build.stderr)
    const result = run(process.execPath, [cli, "recipe-run", "--recipe", recipe, "--artifacts", artifacts, "--json"])
    assert.ifError(result.error)
    const latest = JSON.parse(readFileSync(join(artifacts, "latest-runtime.json"), "utf8"))
    const directory = join(artifacts, latest.paths.runtimeDirectory, "files", "phpunit")
    const diagnostics = readFileSync(join(directory, ".pg-test-result.txt"), "utf8")
    assert.equal(result.status, expectedExit, diagnostics + result.stderr)
    assert.match(diagnostics, /^STAGE_OK:run_tests$/m, diagnostics)
    assert.doesNotMatch(diagnostics, /^STAGE_FAIL:/m)
    return { diagnostics, stdout: result.stdout, directory }
  }

  const passing = runRecipe("passing", { phpunitArgs: ["--filter", "testPass", "--no-testdox"] }, 0)
  assert.match(passing.diagnostics, /^STAGE_OK:project_autoload$[\s\S]*^STAGE_BEGIN:project_bootstrap$/m)
  assert.ok(passing.diagnostics.includes(`PROJECT_AUTOLOAD:${projectAutoloadFile}\n`), passing.diagnostics)
  assert.match(passing.diagnostics, /^ALL TESTS PASSED$/m)
  assert.match(passing.diagnostics, /^TESTS: 1 ASSERTIONS: 1 FAILURES: 0 ERRORS: 0$/m)

  const mixed = runRecipe("mixed", {}, 1)
  assert.match(mixed.diagnostics, /^SOME TESTS FAILED$/m)
  assert.match(mixed.diagnostics, /^TESTS: 2 ASSERTIONS: 2 FAILURES: 1 ERRORS: 0$/m)
  assert.match(readFileSync(join(mixed.directory, ".wp-codebox-junit.xml"), "utf8"), /<failure\b/)

  const selected = runRecipe("selected", { selectedTestFile: "PassingTest.php" }, 0)
  assert.match(selected.diagnostics, /^TESTS: 1 ASSERTIONS: 1 FAILURES: 0 ERRORS: 0$/m)

  const changed = runRecipe("changed", {
    changedTestFiles: ["tests/PassingTest.php"],
    phpunitArgs: ["--testsuite=fixture"],
  }, 0)
  assert.match(changed.diagnostics, /^SCOPED_TEST_FILES requested=1 matched=1$/m)
  assert.match(changed.diagnostics, /^TESTS: 1 ASSERTIONS: 1 FAILURES: 0 ERRORS: 0$/m)

  const listing = runRecipe("listing", { phpunitArgs: ["--list-tests"] }, 0)
  assert.match(listing.diagnostics, /^TESTS: 2 ASSERTIONS: 0 FAILURES: 0 ERRORS: 0$/m)
  assert.match(listing.stdout, /PassingTest::testPass/)
  assert.match(listing.stdout, /FailingTest::testFail/)
})
