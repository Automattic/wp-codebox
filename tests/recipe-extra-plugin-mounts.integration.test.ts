import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

import type { BrowserStartupProgressEvent, LifecycleEvent, MaterializationPhaseResult, MountSpec } from "../packages/runtime-core/src/index.js"
import type { RecipeRunOutput } from "../packages/cli/src/commands/recipe-run-types.js"
import { withTempDir } from "../scripts/test-kit.js"

const execFileAsync = promisify(execFile)

await withTempDir("wp-codebox-extra-plugin-mounts-", async (root) => {
  const plugin = "mount-test"
  const pluginFile = `${plugin}/${plugin}.php`
  const source = join(root, plugin)
  const contents = "<?php\n/* Plugin Name: Mount Test */\nfunction wp_codebox_mount_test() { return 'loaded'; }\n"
  const recipePath = join(root, "recipe.json")
  await mkdir(source)
  await writeFile(join(root, pluginFile), contents)
  await execFileAsync("zip", ["-q", "plugin.zip", pluginFile], { cwd: root })
  const archive = await readFile(join(root, "plugin.zip"))
  const sha256 = createHash("sha256").update(archive).digest("hex")

  for (const [input, stagedBytes] of [["plugin.zip", 0], [plugin, Buffer.byteLength(contents)]] as const) {
    await writeFile(recipePath, JSON.stringify({
      schema: "wp-codebox/workspace-recipe/v1",
      runtime: { backend: "wordpress-playground", wp: "6.5", blueprint: { steps: [] } },
      inputs: { extra_plugins: [{ slug: plugin, pluginFile, source: input, ...(input === "plugin.zip" ? { sha256 } : {}) }] },
      workflow: { steps: [{ command: "wordpress.run-php", args: [`code=
        if (!in_array('${pluginFile}', get_option('active_plugins', array()), true) || !function_exists('wp_codebox_mount_test') || wp_codebox_mount_test() !== 'loaded') {
            throw new RuntimeException('Extra plugin was not activated and loaded');
        }
        $file = WP_PLUGIN_DIR . '/${pluginFile}';
        if (file_put_contents($file, 'updated') !== 7 || file_get_contents($file) !== 'updated') {
            throw new RuntimeException('Plugin directory write did not take effect');
        }
      `] }] },
    }))

    const { stdout } = await execFileAsync(process.execPath, ["packages/cli/dist/index.js", "recipe-run", "--recipe", recipePath, "--artifacts", join(root, `artifacts-${input}`), "--json"], {
      timeout: 180_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    const output = JSON.parse(stdout) as RecipeRunOutput
    assert.equal(output.success, true, stdout)
    assert.ok(output.artifacts?.eventsPath)
    const events = (await readFile(output.artifacts.eventsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as LifecycleEvent)
    const progress = events.find((event) => event.type === "runtime.browser-startup-progress" && (event.data?.event as BrowserStartupProgressEvent)?.phase === "preview:materializing-mounts")
    const staging = (progress?.data?.event as BrowserStartupProgressEvent | undefined)?.detail?.materialization as MaterializationPhaseResult | undefined
    assert.equal((staging?.metadata?.preparation as { bytes?: number } | undefined)?.bytes, stagedBytes, input)
    assert.equal(staging?.metadata?.mounts, stagedBytes === 0 ? 0 : 1, input)
    assert.equal(await readFile(join(root, pluginFile), "utf8"), contents)
    assert.deepEqual(await readFile(join(root, "plugin.zip")), archive)

    if (stagedBytes === 0) {
      const mountEvent = events.find((event) => event.type === "runtime.mounted" && (event.data?.mount as MountSpec)?.target === `/wordpress/wp-content/plugins/${plugin}`)
      const mount = mountEvent?.data?.mount as MountSpec | undefined
      assert.equal(mount?.sourceOwnership, "run-disposable")
      assert.ok(mount?.source)
      await assert.rejects(access(mount.source), { code: "ENOENT" })
    }
  }
})

console.log("recipe extra plugin mount isolation ok")
