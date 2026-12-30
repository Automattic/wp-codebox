import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { RecipeRunPhaseExecutor } from "../packages/cli/src/commands/recipe-run-phase-executor.js"
import { applyPhasedRecipePlugins, preparePhasedRecipePlugins } from "../packages/cli/src/commands/recipe-runtime-setup.js"
import { createRuntime } from "../packages/runtime-core/src/index.js"
import { createPlaygroundRuntimeBackend } from "../packages/runtime-playground/src/index.js"
import { withTempDir } from "../scripts/test-kit.js"

await withTempDir("wp-codebox-phased-plugin-running-site-", async (root) => {
  const plugins = "/wordpress/wp-content/plugins"
  const bootSource = join(root, "boot-fixture")
  const phasedSource = join(root, "phased-fixture")
  await mkdir(bootSource)
  await mkdir(phasedSource)
  await writeFile(join(bootSource, "boot-fixture.php"), `<?php
/* Plugin Name: Boot Fixture */
function codebox_boot_fixture() { return 'boot-fixture-loaded'; }
`)
  const markerFile = join(phasedSource, "marker.txt")
  await writeFile(markerFile, "phased-fixture-loaded")
  await writeFile(join(phasedSource, "phased-fixture.php"), `<?php
/* Plugin Name: Phased Fixture */
function codebox_phased_fixture() { return file_get_contents(__DIR__ . '/marker.txt'); }
add_action('wp_head', function () {
    echo codebox_boot_fixture() . ' ' . codebox_phased_fixture();
});
`)

  const runtime = await createRuntime({
    backend: "wordpress-playground",
    artifactsDirectory: join(root, "artifacts"),
    environment: {
      kind: "wordpress",
      name: "phased-plugin-running-site",
      version: "6.9",
      phpVersion: "8.4",
      workers: 2,
      blueprint: { steps: [{ step: "activatePlugin", pluginPath: `${plugins}/boot-fixture/boot-fixture.php` }] },
    },
    policy: {
      network: "deny",
      filesystem: "readonly-mounts",
      commands: ["wordpress.run-php"],
      secrets: "none",
      approvals: "never",
    },
  }, createPlaygroundRuntimeBackend())

  const runPhp = async (code: string) => {
    const result = await runtime.execute({ command: "wordpress.run-php", args: [`code=${code}`], timeoutMs: 30_000 })
    assert.equal(result.exitCode, 0, result.stderr || result.stdout)
    return result.stdout.trim()
  }
  try {
    await runtime.mount({ type: "directory", source: bootSource, target: `${plugins}/boot-fixture`, mode: "readonly" })
    assert.equal(await runPhp("echo codebox_boot_fixture();"), "boot-fixture-loaded")
    const { previewUrl } = await runtime.info()
    assert.ok(previewUrl)
    const before = await fetch(previewUrl, { signal: AbortSignal.timeout(30_000) })
    assert.equal(before.status, 200)
    assert.doesNotMatch(await before.text(), /phased-fixture-loaded/)

    const phaseExecutor = new RecipeRunPhaseExecutor({ context: { startedAtMs: Date.now(), artifactPointer: { update: async () => undefined } } as never, timeoutMs: 30_000, destroyActiveRuntime: () => runtime.destroy() })
    const prepared = await preparePhasedRecipePlugins([{ source: phasedSource, slug: "phased-fixture", pluginFile: "phased-fixture/phased-fixture.php", activate: true }], root)
    const executions = await applyPhasedRecipePlugins({ plugins: prepared, runtime, phaseExecutor, recipePhase: "steps", recipeStepIndex: 0 })
    for (const command of ["extra-plugin.activate", "phased-plugin.readiness"]) {
      assert.equal(executions.find((execution) => execution.recipeCommand === `${command}:phased-fixture/phased-fixture.php`)?.exitCode, 0)
    }
    assert.deepEqual(phaseExecutor.tracker.list().map((phase) => phase.name), ["mount_phased_plugins", "activate_phased_plugins", "phased_plugin_readiness"])

    // PHP can write to the staged copy without touching the readonly input.
    assert.equal(await runPhp("file_put_contents(WP_PLUGIN_DIR . '/phased-fixture/marker.txt', 'phased-fixture-staged'); echo codebox_boot_fixture() . ' ' . codebox_phased_fixture();"), "boot-fixture-loaded phased-fixture-staged")
    assert.equal(await readFile(markerFile, "utf8"), "phased-fixture-loaded")
    await Promise.all([1, 2].map(async (request) => {
      const response = await fetch(`${previewUrl}/?phased-fixture=${request}`, { signal: AbortSignal.timeout(30_000) })
      assert.equal(response.status, 200)
      assert.match(await response.text(), /boot-fixture-loaded phased-fixture-staged/)
    }))

    // A PHP subprocess started after mounting must inherit the same mounts.
    assert.equal(await runPhp(`
      $child = proc_open(['php', '-r', 'require "${plugins}/boot-fixture/boot-fixture.php"; echo codebox_boot_fixture() . " " . file_get_contents("${plugins}/phased-fixture/marker.txt");'], [1 => ['pipe', 'w']], $pipes);
      echo stream_get_contents($pipes[1]);
      fclose($pipes[1]);
      if (proc_close($child) !== 0) throw new RuntimeException('PHP subprocess failed');
    `), "boot-fixture-loaded phased-fixture-staged")

    const conflictingMount = { type: "directory", source: phasedSource, target: `${plugins}/boot-fixture`, mode: "readonly" as const }
    await assert.rejects(runtime.mount(conflictingMount), /Cannot mount \/wordpress\/wp-content\/plugins\/boot-fixture/)
    await assert.rejects(runtime.materializeStagedInputs!([conflictingMount]), /Directory mount was not applied: \/wordpress\/wp-content\/plugins\/boot-fixture/)
  } finally {
    await runtime.destroy()
  }
})

console.log("phased plugin mounted and activated on a running Playground site")
