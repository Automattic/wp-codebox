import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

// Project-mode suites must start from the database state that core's
// tests/phpunit/includes/install.php leaves behind, not from Playground's
// pretty-permalink site install.
test("project-mode PHPUnit starts from core's test install state", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wp-codebox-phpunit-project-install-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const slug = "project-install-state"
  const plugin = join(root, slug)
  const sandboxPlugin = `/wordpress/wp-content/plugins/${slug}`
  mkdirSync(join(plugin, "tests"), { recursive: true })
  writeFileSync(join(plugin, "composer.json"), JSON.stringify({
    require: { "phpunit/phpunit": "^9.6", "wp-phpunit/wp-phpunit": "^6.8", "yoast/phpunit-polyfills": "^4.0" },
    config: { platform: { php: "8.3.0" } },
  }))
  const install = spawnSync("composer", ["install", "--no-interaction", "--prefer-dist"], { cwd: plugin, encoding: "utf8", timeout: 300_000 })
  if (install.error?.code === "ENOENT") return t.skip("Composer is unavailable")
  assert.ifError(install.error)
  const installOutput = install.stdout + install.stderr
  if (install.status !== 0 && /curl error (?:5|6|7|28|35|60)\b|network is unreachable|could not resolve host|connection timed out/i.test(installOutput)) {
    return t.skip("Composer network access is unavailable")
  }
  assert.equal(install.status, 0, installOutput)

  writeFileSync(join(plugin, `${slug}.php`), "<?php\n/** Plugin Name: Project Install State Fixture */\n")
  writeFileSync(join(plugin, "tests", "bootstrap.php"), `<?php
require_once getenv('WP_TESTS_DIR') . '/includes/functions.php';
define('WP_TESTS_CONFIG_FILE_PATH', getenv('WP_TESTS_CONFIG_FILE_PATH'));
tests_add_filter('muplugins_loaded', static function () {
    require dirname(__DIR__) . '/${slug}.php';
});
require getenv('WP_TESTS_DIR') . '/includes/bootstrap.php';
// Captured after WordPress boots and before PHPUnit runs the first test.
$GLOBALS['project_install_state_initial'] = array(
    'permalink_structure' => get_option('permalink_structure'),
    'using_permalinks' => $GLOBALS['wp_rewrite']->using_permalinks(),
    'rewrite_rules' => get_option('rewrite_rules'),
);
`)
  writeFileSync(join(plugin, "phpunit.xml.dist"), `<phpunit bootstrap="tests/bootstrap.php">
  <testsuites><testsuite name="fixture"><directory>tests</directory></testsuite></testsuites>
</phpunit>
`)
  writeFileSync(join(plugin, "tests", "InstallStateTest.php"), `<?php
final class InstallStateTest extends WP_UnitTestCase {
    public function test_starts_with_plain_permalinks(): void {
        self::assertSame('', $GLOBALS['project_install_state_initial']['permalink_structure']);
        self::assertFalse($GLOBALS['project_install_state_initial']['using_permalinks']);
        self::assertEmpty($GLOBALS['project_install_state_initial']['rewrite_rules']);
        self::assertSame('', get_option('permalink_structure'));
        self::assertStringContainsString('?paged=2', get_pagenum_link(2));
    }
}
`)

  const options = join(root, "options.json")
  const recipe = join(root, "recipe.json")
  const artifacts = join(root, "artifacts")
  writeFileSync(options, JSON.stringify({
    pluginSlug: slug,
    pluginSource: plugin,
    phpVersion: "8.3",
    bootstrapMode: "project",
    autoloadFile: "",
    projectAutoloadFile: `${sandboxPlugin}/vendor/autoload.php`,
    testsDir: `${sandboxPlugin}/vendor/wp-phpunit/wp-phpunit`,
  }))
  const cli = (...args: string[]) => spawnSync(process.execPath, ["packages/cli/dist/index.js", ...args], {
    encoding: "utf8", timeout: 300_000, maxBuffer: 8 * 1024 * 1024,
  })
  const build = cli("recipe", "build", "phpunit", "--options", options, "--output", recipe)
  assert.ifError(build.error)
  assert.equal(build.status, 0, build.stderr)
  const result = cli("recipe-run", "--recipe", recipe, "--artifacts", artifacts, "--json")
  assert.ifError(result.error)
  const output = result.stdout + result.stderr
  assert.equal(result.status, 0, output)
  const latest = JSON.parse(readFileSync(join(artifacts, "latest-runtime.json"), "utf8"))
  const directory = join(artifacts, latest.paths.runtimeDirectory, "files/phpunit")
  const completed = readFileSync(join(directory, ".wp-codebox-result.txt"), "utf8")
  const summary = JSON.parse(completed.match(/^WP_CODEBOX_PHPUNIT_RESULT:(.+)$/m)?.[1] ?? "null")
  assert.ok(summary, output)
  assert.deepEqual([summary.status, summary.total, summary.failures, summary.errors], ["passed", 1, 0, 0], output)
})
