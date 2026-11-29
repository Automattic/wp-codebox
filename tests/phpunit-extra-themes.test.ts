import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { runRecipeBuildCommand } from "../packages/cli/src/commands/recipe-build.js"
import { validateWorkspaceRecipeSemantics } from "../packages/cli/src/recipe-validation.js"
import { assertWorkspaceRecipeJsonSchema, buildWordPressPhpunitRecipe, phpunitDependencyThemes, type WorkspaceRecipe } from "../packages/runtime-core/src/index.js"
import { parsePhpunitDependencyThemes, phpunitRunCode, type PhpunitRunCodeOptions } from "../packages/runtime-playground/src/phpunit-command-handlers.js"
import { withTempDir } from "../scripts/test-kit.js"

// Coverage for https://github.com/Automattic/wp-codebox/issues/2604:
// wordpress.phpunit recipes can declare theme dependencies (extra_themes).

function phpunitStepArg(recipe: WorkspaceRecipe, name: string): string | undefined {
  const step = recipe.workflow.steps.find((candidate) => candidate.command === "wordpress.phpunit")
  return step?.args?.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)
}

function extractPhpFunction(source: string, functionName: string): string {
  const start = source.indexOf(`function ${functionName}(`)
  assert.notEqual(start, -1, `expected generated PHP to declare ${functionName}`)
  let depth = 0
  let sawBody = false
  for (let index = start; index < source.length; index++) {
    const character = source[index]
    if (character === "{") {
      depth++
      sawBody = true
    } else if (character === "}") {
      depth--
      if (sawBody && depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error(`could not find the end of ${functionName}`)
}

function runCodeOptions(overrides: Partial<PhpunitRunCodeOptions> = {}): PhpunitRunCodeOptions {
  return {
    pluginSlug: "theme-consumer",
    cwd: "/wordpress/wp-content/plugins/theme-consumer",
    autoloadFile: "/wp-codebox-vendor/autoload.php",
    testsDir: "/wp-codebox-vendor/wp-phpunit/wp-phpunit",
    phpunitXml: "/wordpress/wp-content/plugins/theme-consumer/phpunit.xml.dist",
    phpunitXmlIsDefault: true,
    selectedTestFile: "",
    changedTestFiles: [],
    phpunitArgs: [],
    env: {},
    wpConfigDefines: {},
    dependencyMounts: [],
    bootstrapFiles: [],
    bootstrapMode: "managed",
    projectBootstrap: "",
    multisite: false,
    databaseType: "sqlite",
    ...overrides,
  }
}

// 1. `recipe build phpunit` accepts extra_themes and emits them into the recipe.
await withTempDir("wp-codebox-phpunit-extra-themes-build-", async (directory) => {
  const optionsPath = join(directory, "options.json")
  const outputPath = join(directory, "recipe.json")
  await writeFile(optionsPath, JSON.stringify({
    pluginSlug: "theme-consumer",
    pluginSource: "./theme-consumer",
    extra_plugins: [{ source: "./helper-plugin", slug: "helper-plugin" }],
    extra_themes: [
      { source: "./themes/extrachill/", activate: true },
      { source: "./themes/spare", slug: "spare-theme" },
    ],
  }))

  assert.equal(await runRecipeBuildCommand(["phpunit", "--options", optionsPath, "--output", outputPath]), 0)
  const recipe = JSON.parse(await readFile(outputPath, "utf8")) as WorkspaceRecipe
  assertWorkspaceRecipeJsonSchema(recipe)
  assert.deepEqual(recipe.inputs?.extra_themes, [
    { source: "./themes/extrachill/", activate: true },
    { source: "./themes/spare", slug: "spare-theme" },
  ])
  assert.deepEqual(JSON.parse(phpunitStepArg(recipe, "dependency-themes-json") ?? "null"), [
    { slug: "extrachill", path: "/wordpress/wp-content/themes/extrachill", activate: true },
    { slug: "spare-theme", path: "/wordpress/wp-content/themes/spare-theme", activate: false },
  ])
  assert.deepEqual(recipe.inputs?.extra_plugins, [{ source: "./helper-plugin", slug: "helper-plugin" }])
})

// Recipes without theme dependencies keep their previous shape.
{
  const recipe = buildWordPressPhpunitRecipe({ pluginSlug: "theme-consumer" })
  assert.equal(recipe.inputs?.extra_themes, undefined)
  assert.equal(phpunitStepArg(recipe, "dependency-themes-json"), undefined)
}

// Builder guards mirror recipe extra_themes rules.
assert.throws(() => buildWordPressPhpunitRecipe({ pluginSlug: "x", extra_themes: [{ source: "./a", activate: true }, { source: "./b", activate: true }] }), /at most one active theme/)
assert.throws(() => buildWordPressPhpunitRecipe({ pluginSlug: "x", extra_themes: [{ source: "./a" }, { source: "./other/a" }] }), /slugs must be unique: a/)
assert.throws(() => buildWordPressPhpunitRecipe({ pluginSlug: "x", extra_themes: [{ activate: true }] }), /requires source/)
assert.throws(() => buildWordPressPhpunitRecipe({ pluginSlug: "x", extra_themes: [{ source: "https://example.test/theme.zip" }] }), /set slug or mountSlug/)
assert.deepEqual(phpunitDependencyThemes([{ source: "https://example.test/theme.zip", mountSlug: "remote-theme", activate: true }]), [
  { slug: "remote-theme", path: "/wordpress/wp-content/themes/remote-theme", activate: true },
])

// 2. Validation: a theme passed as extra_plugins points to extra_themes; extra_themes validates cleanly.
await withTempDir("wp-codebox-phpunit-extra-themes-validate-", async (directory) => {
  const themeDir = join(directory, "themes", "extrachill")
  await mkdir(themeDir, { recursive: true })
  await writeFile(join(themeDir, "style.css"), "/*\nTheme Name: Extra Chill\n*/\n")
  await writeFile(join(themeDir, "functions.php"), "<?php\nfunction extrachill_helper() { return 'theme'; }\n")
  await writeFile(join(themeDir, "index.php"), "<?php\n")
  const pluginDir = join(directory, "theme-consumer")
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(pluginDir, "theme-consumer.php"), "<?php\n/* Plugin Name: Theme Consumer */\n")
  const recipePath = join(directory, "recipe.json")

  const misdeclared = buildWordPressPhpunitRecipe({ pluginSlug: "theme-consumer", pluginSource: pluginDir, extra_plugins: [{ source: themeDir }] })
  const issues = await validateWorkspaceRecipeSemantics(misdeclared, recipePath)
  const pluginFileIssue = issues.find((issue) => issue.path === "$.inputs.extra_plugins[0].pluginFile")
  assert.ok(pluginFileIssue, JSON.stringify(issues))
  assert.equal(pluginFileIssue.code, "missing-path")
  assert.match(pluginFileIssue.message, /looks like a theme/)
  assert.match(pluginFileIssue.message, /Theme Name:/)
  assert.match(pluginFileIssue.message, /extra_themes/)

  // A plain missing plugin entry (no theme header) keeps the original message.
  const notTheme = join(directory, "not-a-theme")
  await mkdir(notTheme, { recursive: true })
  await writeFile(join(notTheme, "readme.txt"), "nothing\n")
  const plainIssues = await validateWorkspaceRecipeSemantics(buildWordPressPhpunitRecipe({ pluginSlug: "theme-consumer", pluginSource: pluginDir, extra_plugins: [{ source: notTheme }] }), recipePath)
  const plainIssue = plainIssues.find((issue) => issue.path === "$.inputs.extra_plugins[0].pluginFile")
  assert.ok(plainIssue, JSON.stringify(plainIssues))
  assert.doesNotMatch(plainIssue.message, /extra_themes/)
  assert.match(plainIssue.message, /^File does not exist: /)

  const declared = buildWordPressPhpunitRecipe({ pluginSlug: "theme-consumer", pluginSource: pluginDir, extra_themes: [{ source: themeDir, activate: true }] })
  assertWorkspaceRecipeJsonSchema(declared)
  const declaredIssues = await validateWorkspaceRecipeSemantics(declared, recipePath)
  assert.deepEqual(declaredIssues.filter((issue) => issue.path.includes("extra_themes") || issue.path.includes("extra_plugins")), [])
})

// 3. Runner arg parsing for dependency-themes-json.
assert.deepEqual(parsePhpunitDependencyThemes([{ slug: "extrachill", activate: true }, { slug: "base", path: "/wordpress/wp-content/themes/base/" }]), [
  { slug: "extrachill", path: "/wordpress/wp-content/themes/extrachill", activate: true },
  { slug: "base", path: "/wordpress/wp-content/themes/base", activate: false },
])
assert.throws(() => parsePhpunitDependencyThemes(["extrachill"]), /must be objects/)
assert.throws(() => parsePhpunitDependencyThemes([{ slug: "../escape" }]), /theme directory slug/)
assert.throws(() => parsePhpunitDependencyThemes([{ slug: "a", path: "/tmp/a" }]), /theme path must be/)
assert.throws(() => parsePhpunitDependencyThemes([{ slug: "a", activate: true }, { slug: "b", activate: true }]), /at most one active theme/)

// 4. Managed bootstrap: generated PHP is valid, threads the theme list, and loads
//    theme functions after dependency plugins but before fixtures/tests.
const dependencyThemes = [{ slug: "child-theme", path: "/wordpress/wp-content/themes/child-theme", activate: true }, { slug: "parent-theme", path: "/wordpress/wp-content/themes/parent-theme", activate: false }]
const runCode = phpunitRunCode(runCodeOptions({ dependencyThemes }))
assert.ok(runCode.includes(`$dependency_themes = json_decode(${JSON.stringify(JSON.stringify(dependencyThemes))}, true);`))
const loadDepsAt = runCode.indexOf("$dependency_load = pg_run_load_deps_stage(")
const themeStageAt = runCode.indexOf("$theme_dependency_load = pg_run_load_theme_deps_stage(array('themes' => $dependency_themes));")
const initReplayAt = runCode.indexOf("pg_run_deferred_wordpress_hook_callbacks($deferred_install_init_callbacks, array(), 'init');")
const fixturesAt = runCode.indexOf("pg_stage_begin('load_fixtures');")
assert.ok(loadDepsAt > 0 && themeStageAt > loadDepsAt, "theme dependencies load after dependency plugins")
assert.ok(initReplayAt > themeStageAt, "theme init callbacks are captured before the deferred init replay")
assert.ok(fixturesAt > themeStageAt, "theme functions load before fixtures and component tests")
assert.ok(phpunitRunCode(runCodeOptions()).includes("$dependency_themes = json_decode(\"[]\", true);"))

await withTempDir("wp-codebox-phpunit-extra-themes-lint-", async (directory) => {
  const scriptPath = join(directory, "runner.php")
  await writeFile(scriptPath, `<?php\n${runCode}\n`)
  execFileSync("php", ["-l", scriptPath], { encoding: "utf8" })
})

// Execute the generated theme stage against real theme directories with minimal
// WordPress stubs: the active child theme and its parent are activated, both
// functions.php files load (child first), after_setup_theme callbacks run, and
// theme helpers become callable from subsequent (test) code.
await withTempDir("wp-codebox-phpunit-extra-themes-stage-", async (directory) => {
  const contentDir = join(directory, "wp-content")
  const parentDir = join(contentDir, "themes", "parent-theme")
  const childDir = join(contentDir, "themes", "child-theme")
  await mkdir(parentDir, { recursive: true })
  await mkdir(childDir, { recursive: true })
  await writeFile(join(parentDir, "style.css"), "/*\nTheme Name: Parent Theme\n*/\n")
  await writeFile(join(parentDir, "functions.php"), "<?php\n$GLOBALS['load_order'][] = 'parent';\nfunction parent_theme_helper() { return 'parent-helper'; }\nadd_action('after_setup_theme', function () { $GLOBALS['setup'][] = 'parent'; });\n")
  await writeFile(join(childDir, "style.css"), "/*\n * Theme Name: Child Theme\n * Template: parent-theme\n */\n")
  await writeFile(join(childDir, "functions.php"), "<?php\n$GLOBALS['load_order'][] = 'child';\nfunction child_theme_helper() { return parent_theme_helper() . '+child'; }\n")

  const stageFunctions = ["pg_theme_style_headers", "pg_resolve_dependency_theme_dir", "pg_run_load_theme_deps_stage"].map((name) => extractPhpFunction(runCode, name)).join("\n\n")
  const harness = `<?php
define('WP_CONTENT_DIR', ${JSON.stringify(contentDir)});
$GLOBALS['log'] = array(); $GLOBALS['options'] = array(); $GLOBALS['hooks'] = array(); $GLOBALS['load_order'] = array(); $GLOBALS['setup'] = array();
function pg_stage_begin($stage) { $GLOBALS['log'][] = 'begin:' . $stage; }
function pg_stage_ok($stage) { $GLOBALS['log'][] = 'ok:' . $stage; }
function pg_stage_fail($stage, $e) { echo json_encode(array('failed' => $stage, 'error' => $e->getMessage())); exit(0); }
function pg_log($message) { $GLOBALS['log'][] = $message; }
function update_option($name, $value) { $GLOBALS['options'][$name] = $value; return true; }
function add_action($hook, $callback) { $GLOBALS['hooks'][$hook][] = $callback; return true; }
function pg_snapshot_wordpress_hook_callbacks($hook) { return array('count' => count($GLOBALS['hooks'][$hook] ?? array())); }
function pg_defer_new_wordpress_hook_callbacks($hook, $before) { $all = $GLOBALS['hooks'][$hook] ?? array(); $GLOBALS['hooks'][$hook] = array_slice($all, 0, $before['count']); return array_slice($all, $before['count']); }
function pg_run_deferred_wordpress_hook_callbacks($deferred, $args, $hook) { foreach ($deferred as $callback) { $callback(); } }
${stageFunctions}
$dependency_themes = json_decode(${JSON.stringify(JSON.stringify(dependencyThemes))}, true);
$result = pg_run_load_theme_deps_stage(array('themes' => $dependency_themes));
// Simulates a component test calling theme helpers after bootstrap.
echo json_encode(array(
  'result' => $result,
  'options' => $GLOBALS['options'],
  'load_order' => $GLOBALS['load_order'],
  'setup' => $GLOBALS['setup'],
  'log' => $GLOBALS['log'],
  'helper' => function_exists('child_theme_helper') ? child_theme_helper() : null,
));
`
  const harnessPath = join(directory, "harness.php")
  await writeFile(harnessPath, harness)
  const output = JSON.parse(execFileSync("php", [harnessPath], { encoding: "utf8" })) as {
    failed?: string
    error?: string
    result: { stylesheet: string; template: string; loaded: string[] }
    options: Record<string, string>
    load_order: string[]
    setup: string[]
    log: string[]
    helper: string | null
  }
  assert.equal(output.failed, undefined, output.error)
  assert.equal(output.result.stylesheet, "child-theme")
  assert.equal(output.result.template, "parent-theme")
  assert.deepEqual(output.options, { template: "parent-theme", stylesheet: "child-theme" })
  assert.deepEqual(output.load_order, ["child", "parent"])
  assert.deepEqual(output.setup, ["parent"])
  assert.equal(output.helper, "parent-helper+child")
  assert.ok(output.log.includes("THEME_DEPENDENCY_ACTIVE child-theme template=parent-theme"), JSON.stringify(output.log))
  assert.deepEqual(output.log.filter((line) => line.startsWith("begin:") || line.startsWith("ok:")), ["begin:load_theme_deps", "ok:load_theme_deps"])

  // An unmounted theme dependency fails the stage with a clear error.
  const missing = harness.replace(JSON.stringify(JSON.stringify(dependencyThemes)), JSON.stringify(JSON.stringify([{ slug: "missing-theme", path: "/wordpress/wp-content/themes/missing-theme", activate: true }])))
  await writeFile(harnessPath, missing)
  const failure = JSON.parse(execFileSync("php", [harnessPath], { encoding: "utf8" })) as { failed?: string; error?: string }
  assert.equal(failure.failed, "load_theme_deps")
  assert.match(failure.error ?? "", /not mounted as a direct child of the WordPress themes root/)
})

console.log("phpunit extra_themes tests passed")
