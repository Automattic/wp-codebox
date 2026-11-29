import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { buildWordPressPhpunitRecipe } from "../packages/runtime-core/src/index.js"

// End-to-end coverage for https://github.com/Automattic/wp-codebox/issues/2604:
// a plugin whose PHPUnit tests call a sibling theme's functions.php helpers runs
// green when the theme is declared through the phpunit builder's extra_themes.

const execFileAsync = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), "wp-codebox-phpunit-extra-themes-"))
const harnessFixture = join(root, "harness")
const harnessVendor = join(harnessFixture, "vendor")

try {
  await cp("tests/fixtures/phpunit-playground-harness", harnessFixture, { recursive: true })
  await execFileAsync("composer", ["install", "--no-interaction", "--prefer-dist"], { cwd: harnessFixture, timeout: 300_000, maxBuffer: 2 * 1024 * 1024 })
  const pluginDir = join(root, "theme-consumer")
  const themeDir = join(root, "themes", "consumer-theme")
  await mkdir(join(pluginDir, "tests"), { recursive: true })
  await mkdir(themeDir, { recursive: true })
  await writeFile(join(pluginDir, "theme-consumer.php"), "<?php\n/** Plugin Name: Theme Consumer */\n")
  await writeFile(join(pluginDir, "phpunit.xml.dist"), `<?xml version="1.0"?>\n<phpunit><testsuites><testsuite name="default"><directory suffix="Test.php">tests</directory></testsuite></testsuites></phpunit>\n`)
  await writeFile(join(pluginDir, "tests", "ThemeHelperTest.php"), `<?php
class ThemeHelperTest extends WP_UnitTestCase {
    public function test_theme_helper_is_loaded() {
        $this->assertTrue(function_exists('consumer_theme_helper'));
        $this->assertSame('consumer-theme-helper', consumer_theme_helper());
        $this->assertSame('consumer-theme', get_stylesheet());
        $this->assertTrue(did_action('consumer_theme_setup') > 0);
    }
}
`)
  await writeFile(join(themeDir, "style.css"), "/*\nTheme Name: Consumer Theme\n*/\n")
  await writeFile(join(themeDir, "index.php"), "<?php\n")
  await writeFile(join(themeDir, "functions.php"), "<?php\nfunction consumer_theme_helper() { return 'consumer-theme-helper'; }\nadd_action('after_setup_theme', function () { do_action('consumer_theme_setup'); });\n")

  const recipe = buildWordPressPhpunitRecipe({
    pluginSlug: "theme-consumer",
    pluginSource: pluginDir,
    mounts: [{ source: harnessVendor, target: "/wp-codebox-vendor", mode: "readonly" }],
    extra_themes: [{ source: themeDir, activate: true }],
  })
  const recipePath = join(root, "recipe.json")
  await writeFile(recipePath, `${JSON.stringify(recipe, null, 2)}\n`)

  let stdout = ""
  try {
    stdout = (await execFileAsync(process.execPath, ["packages/cli/dist/index.js", "recipe-run", "--recipe", recipePath, "--artifacts", join(root, "artifacts"), "--json"], { cwd: process.cwd(), timeout: 600_000, maxBuffer: 16 * 1024 * 1024 })).stdout
  } catch (error) {
    stdout = error && typeof error === "object" && "stdout" in error ? String(error.stdout) : ""
    if (!stdout) throw error
  }
  const output = JSON.parse(stdout) as { success?: boolean; error?: unknown }
  assert.equal(output.success, true, stdout.slice(0, 8000))
  assert.match(stdout, /OK \(1 test, 4 assertions\)/, stdout.slice(0, 8000))
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log("phpunit extra_themes integration ok")
