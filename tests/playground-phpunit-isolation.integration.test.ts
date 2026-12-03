import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

for (const major of [9, 10, 11, 12]) {
  test(`PHPUnit ${major} runs an isolated test between regular tests`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "wp-codebox-phpunit-isolation-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const slug = "isolation-fixture"
    const plugin = join(root, slug)
    const sandboxPlugin = `/wordpress/wp-content/plugins/${slug}`
    const managed = major === 9
    const phpVersion = major === 12 ? "8.4" : "8.3"
    const harness = join(root, "harness")
    mkdirSync(join(plugin, "tests"), { recursive: true })
    if (managed) {
      cpSync("tests/fixtures/phpunit-playground-harness", harness, { recursive: true })
    } else {
      writeFileSync(join(plugin, "composer.json"), JSON.stringify({
        require: { "phpunit/phpunit": `^${major}`, "wp-phpunit/wp-phpunit": "^6.8" },
        config: { platform: { php: `${phpVersion}.0` } },
      }))
    }
    const install = spawnSync("composer", ["install", "--no-interaction", "--prefer-dist"], {
      cwd: managed ? harness : plugin, encoding: "utf8", timeout: 300_000,
    })
    if (install.error?.code === "ENOENT") return t.skip("Composer is unavailable")
    assert.ifError(install.error)
    const installOutput = install.stdout + install.stderr
    if (install.status !== 0 && /curl error (?:5|6|7|28|35|60)\b|network is unreachable|could not resolve host|connection timed out/i.test(installOutput)) {
      return t.skip("Composer network access is unavailable")
    }
    assert.equal(install.status, 0, installOutput)

    writeFileSync(join(plugin, `${slug}.php`), "<?php\n/** Plugin Name: PHPUnit Isolation Fixture */\n")
    writeFileSync(join(plugin, "tests", "bootstrap.php"), "<?php\nrequire_once getenv('WP_TESTS_DIR') . '/includes/functions.php';\n")
    writeFileSync(join(plugin, "phpunit.xml.dist"), `<phpunit${managed ? "" : ' bootstrap="tests/bootstrap.php"'}>
  <testsuites><testsuite name="fixture"><directory>tests</directory></testsuite></testsuites>
</phpunit>
`)
    const testFile = join(plugin, "tests", "IsolationTest.php")
    const testCode = `<?php
final class IsolationTest extends PHPUnit\\Framework\\TestCase {
    public function testBefore(): void {
        define('ISOLATION_PARENT_ONLY', true);
        file_put_contents(sys_get_temp_dir() . '/isolation-parent', 'parent');
        self::assertTrue(function_exists('tests_add_filter'));
    }

    ${managed ? "/** @runInSeparateProcess\n     * @preserveGlobalState disabled\n     */" : "#[PHPUnit\\Framework\\Attributes\\RunInSeparateProcess]\n    #[PHPUnit\\Framework\\Attributes\\PreserveGlobalState(false)]"}
    public function testIsolated(): void {
        if (defined('ISOLATION_PARENT_ONLY') || file_get_contents(sys_get_temp_dir() . '/isolation-parent') !== 'parent') {
            self::fail('The worker must have fresh PHP state and share the parent filesystem');
        }
        ${managed ? "require_once dirname(PHPUNIT_COMPOSER_INSTALL) . '/wp-phpunit/wp-phpunit/includes/functions.php';" : ""}
        self::assertTrue(function_exists('tests_add_filter'));
    }

    public function testAfter(): void {
        self::assertTrue(defined('ISOLATION_PARENT_ONLY'));
    }
}
`
    writeFileSync(testFile, testCode)

    const options = join(root, "options.json")
    const recipe = join(root, "recipe.json")
    const artifacts = join(root, "artifacts")
    writeFileSync(options, JSON.stringify({
      pluginSlug: slug,
      pluginSource: plugin,
      phpVersion,
      ...(managed ? {
        mounts: [{ source: join(harness, "vendor"), target: "/wp-codebox-vendor", mode: "readonly" }],
      } : {
        bootstrapMode: "project",
        autoloadFile: "",
        projectAutoloadFile: `${sandboxPlugin}/vendor/autoload.php`,
        testsDir: `${sandboxPlugin}/vendor/wp-phpunit/wp-phpunit`,
      }),
    }))
    function cli(...args: string[]) {
      return spawnSync(process.execPath, ["packages/cli/dist/index.js", ...args], {
        encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
      })
    }
    const build = cli("recipe", "build", "phpunit", "--options", options, "--output", recipe)
    assert.ifError(build.error)
    assert.equal(build.status, 0, build.stderr)
    const result = cli("recipe-run", "--recipe", recipe, "--artifacts", artifacts, "--json")
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const latest = JSON.parse(readFileSync(join(artifacts, "latest-runtime.json"), "utf8"))
    const directory = join(artifacts, latest.paths.runtimeDirectory, "files/phpunit")
    const completed = readFileSync(join(directory, ".wp-codebox-result.txt"), "utf8")
    const summary = JSON.parse(completed.match(/^WP_CODEBOX_PHPUNIT_RESULT:(.+)$/m)?.[1] ?? "null")
    assert.deepEqual([summary.status, summary.total, summary.assertions, summary.errors, summary.failures], ["passed", 3, 3, 0, 0])

    if (managed) {
      // The managed WordPress connection cannot be serialized. Keep the default
      // preservation setting and confirm that this affects only the isolated test.
      writeFileSync(testFile, testCode.replace("\n     * @preserveGlobalState disabled", ""))
      const fallback = cli("recipe-run", "--recipe", recipe, "--artifacts", join(root, "fallback"), "--json")
      assert.ifError(fallback.error)
      assert.equal(fallback.status, 1, fallback.stderr || fallback.stdout)
      const output = fallback.stdout + fallback.stderr
      assert.match(output, /Unable to preserve PHPUnit isolation globals/)
      assert.match(output, /Tests: 3, Assertions: 2, Errors: 1/)
      assert.match(output, /completed failed; total 3; failed 1; skipped 0; failures 0; errors 1/)
    }
  })
}
