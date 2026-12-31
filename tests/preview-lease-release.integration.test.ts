import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

// A held run whose lease is released ends well: its result is the recipe's.
const cli = join(import.meta.dirname, "../packages/cli/dist/index.js")
const wpCodebox = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args, "--json"], { maxBuffer: 64 * 1024 * 1024 })).stdout)
const root = await mkdtemp(join(tmpdir(), "wp-codebox-preview-lease-release-"))
const recipe = join(root, "recipe.json"), output = join(root, "output.json")
try {
  await writeFile(recipe, JSON.stringify({
    schema: "wp-codebox/workspace-recipe/v1",
    runtime: { wp: "latest", blueprint: { steps: [] } },
    workflow: { steps: [{ command: "wordpress.wp-cli", args: ["command=option update blogname Held"] }] },
  }))
  const lease = await wpCodebox("recipe-run", "--recipe", recipe, "--artifacts", join(root, "artifacts"), "--output", output, "--preview-lease", "--preview-hold-seconds", "300")
  assert.equal(lease.status, "available")
  assert.match(await (await fetch(lease.preview.localUrl ?? lease.preview.url)).text(), /Held/)
  await wpCodebox("preview-lease", "release", "--lease-file", lease.leaseFile)
  const deadline = Date.now() + 60_000
  let result: { success: boolean; error?: unknown } | undefined
  while (!result && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    result = await readFile(output, "utf8").then(JSON.parse).catch(() => undefined)
  }
  assert.ok(result, "the run ends once its lease is released")
  assert.deepEqual([result.success, result.error], [true, undefined])
  assert.equal(JSON.parse(await readFile(lease.leaseFile, "utf8")).status, "released")
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log("preview lease release ok")
