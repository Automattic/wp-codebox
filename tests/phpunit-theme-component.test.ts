import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"

import { runRecipeBuildCommand } from "../packages/cli/src/commands/recipe-build.js"
import { assertWorkspaceRecipeJsonSchema, buildWordPressPhpunitRecipe, type WorkspaceRecipe } from "../packages/runtime-core/src/index.js"
import { phpunitActivateThemePhp } from "../packages/runtime-playground/src/phpunit-active-theme.js"
import { phpunitTestInstallCode } from "../packages/runtime-playground/src/phpunit-command-handlers.js"
import { runPhpunitCommand } from "../packages/runtime-playground/src/wordpress-command-runners.js"
import { phpStringLiteral, withTempDir, wordpressRuntimeSpec } from "../scripts/test-kit.js"

const themeRoot = "/wordpress/wp-content/themes/demo-theme"

function stepArgs(recipe: WorkspaceRecipe): string[] {
  return recipe.workflow.steps[0].args ?? []
}

test("the builder mounts a theme and points every path at it", () => {
  const recipe = buildWordPressPhpunitRecipe({ componentType: "theme", pluginSlug: "demo-theme", pluginSource: "/src/demo-theme" })
  assertWorkspaceRecipeJsonSchema(recipe)
  assert.deepEqual(recipe.inputs?.mounts, [{ source: "/src/demo-theme", target: themeRoot, mode: "readwrite" }])
  for (const arg of ["component-type=theme", "plugin-slug=demo-theme", `cwd=${themeRoot}`, `test-root=${themeRoot}/tests`, `phpunit-xml=${themeRoot}/phpunit.xml.dist`]) {
    assert.ok(stepArgs(recipe).includes(arg), arg)
  }
  assert.equal(JSON.stringify(recipe).includes("wp-content/plugins"), false)
})

test("plugin recipes do not change", () => {
  const options = { pluginSlug: "demo", pluginSource: "/src/demo" }
  const recipe = buildWordPressPhpunitRecipe(options)
  assert.equal(stepArgs(recipe).some((arg) => arg.startsWith("component-type=")), false)
  assert.ok(stepArgs(recipe).includes("cwd=/wordpress/wp-content/plugins/demo"))
  assert.equal(JSON.stringify(buildWordPressPhpunitRecipe({ ...options, componentType: "plugin" })), JSON.stringify(recipe))
})

test("unknown component types are rejected", async () => {
  assert.throws(() => buildWordPressPhpunitRecipe({ componentType: "block" as never, pluginSlug: "demo" }), /Unsupported PHPUnit component type: block/)
  await assert.rejects(invocations(["plugin-slug=demo", "component-type=block"]), /does not support component-type=block/)
})

test("recipe build phpunit accepts the component type", async () => {
  await withTempDir("wp-codebox-phpunit-theme-build-", async (directory) => {
    const optionsPath = join(directory, "options.json")
    const outputPath = join(directory, "recipe.json")
    const options = { componentType: "theme" as const, pluginSlug: "demo-theme", pluginSource: "/src/demo-theme", phpunitArgs: ["--filter", "One"] }
    await writeFile(optionsPath, JSON.stringify(options))
    assert.equal(await runRecipeBuildCommand(["phpunit", "--options", optionsPath, "--output", outputPath]), 0)
    const recipe = JSON.parse(await readFile(outputPath, "utf8")) as WorkspaceRecipe
    assert.deepEqual(stepArgs(recipe), stepArgs(buildWordPressPhpunitRecipe(options)))
    assert.deepEqual(recipe.inputs?.mounts, [{ source: "/src/demo-theme", target: themeRoot, mode: "readwrite" }])
  })
})

/** Runs the command against a stub Playground and returns the PHP of each request. */
async function invocations(args: string[]): Promise<string[]> {
  const requests: string[] = []
  await withTempDir("wp-codebox-phpunit-theme-run-", async (artifactRoot) => {
    await runPhpunitCommand({
      artifactRoot,
      mounts: [],
      runPlaygroundCommand: async (_command, _server, input) => {
        const code = String((input as { code: string }).code)
        const encoded = code.match(/base64_decode\('([^']+)'\)/)?.[1]
        requests.push(encoded ? Buffer.from(encoded, "base64").toString("utf8") : code)
        return { text: "ok", exitCode: 0 }
      },
      runtimeSpec: wordpressRuntimeSpec({ commands: ["wordpress.phpunit"] }),
      server: { playground: {} } as never,
      spec: { command: "wordpress.phpunit", args },
    })
  })
  return requests
}

test("managed mode activates the theme in the install request, then lets core load it", async () => {
  for (const multisite of ["0", "1"]) {
    const requests = await invocations(["plugin-slug=demo-theme", "component-type=theme", `multisite=${multisite}`])
    assert.equal(requests.length, 2)
    const [install, run] = requests
    assert.ok(install.indexOf("$active_theme = \"demo-theme\";") > install.indexOf("/includes/install.php'"), "the theme is activated after core's install")
    assert.ok(run.includes("'load_active_theme' => true"))
    assert.ok(run.includes(`$plugin_path = "${themeRoot}";`))
    assert.ok(run.includes(`$test_root = "${themeRoot}/tests";`))
    assert.ok(run.includes(`${themeRoot}/phpunit.xml.dist`))
    assert.equal(run.includes("$loaded_component_file = pg_run_load_component_stage("), false, "functions.php is left to WordPress")
  }
})

test("project bootstrap and discovery do not activate the theme", async () => {
  const project = await invocations(["plugin-slug=demo-theme", "component-type=theme", "bootstrap-mode=project"])
  assert.equal(project.length, 2)
  assert.equal(project[0].includes("pg_activate_theme"), false)
  assert.ok(project[1].includes(`$plugin_path = "${themeRoot}";`))
  await assert.rejects(invocations(["plugin-slug=demo-theme", "component-type=theme", "discovery-only=1"]), /without a valid discovery result/)
})

test("managed plugin runs still install and load in one request", async () => {
  const requests = await invocations(["plugin-slug=demo"])
  assert.equal(requests.length, 1)
  assert.ok(requests[0].includes("$loaded_component_file = pg_run_load_component_stage("))
  assert.ok(requests[0].includes('$plugin_path = "/wordpress/wp-content/plugins/demo";'))
})

test("generated PHP parses", async () => {
  const run = (await invocations(["plugin-slug=demo-theme", "component-type=theme"]))[1]
  const install = phpunitTestInstallCode({ testsDir: "/tests", env: {}, wpConfigDefines: {}, databaseType: "sqlite", multisite: true, activeTheme: "demo-theme" })
  await withTempDir("wp-codebox-phpunit-theme-lint-", async (directory) => {
    for (const [name, code] of Object.entries({ run, install })) {
      const file = join(directory, `${name}.php`)
      await writeFile(file, code.startsWith("<?php") ? code : `<?php\n${code}\n`)
      execFileSync("php", ["-l", file], { encoding: "utf8" })
    }
  })
})

test("activation names a missing parent theme", async () => {
  await withTempDir("wp-codebox-phpunit-theme-activate-", async (content) => {
    const script = join(content, "activate.php")
    await writeFile(script, `<?php
define('WP_CONTENT_DIR', ${phpStringLiteral(content)});
class FakeTheme { function get_template() { return 'parent-theme'; } function errors() { return false; } }
function wp_clean_themes_cache() {}
function wp_get_theme($slug, $root) { return new FakeTheme(); }
function is_wp_error($value) { return false; }
function switch_theme($slug) { echo 'switched:' . $slug . ':'; }
${phpunitActivateThemePhp()}
try { echo pg_activate_theme('child-theme'); } catch (RuntimeException $e) { echo $e->getMessage(); }
`)
    const activate = () => execFileSync("php", [script], { encoding: "utf8" })
    assert.match(activate(), /^Parent theme "parent-theme" of child theme "child-theme" is missing; mount it at .*\/themes\/parent-theme\.$/)
    await mkdir(join(content, "themes", "parent-theme"), { recursive: true })
    await writeFile(join(content, "themes", "parent-theme", "style.css"), "/* Theme Name: Parent */")
    assert.equal(activate(), "switched:child-theme:parent-theme")
  })
})
