import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { parseProductSiteInput } from "../.github/scripts/run-agent-task/product-site-request.mjs"
import { withProductSiteRuntimeTask } from "../packages/cli/src/commands/agent-task-run.js"
import { normalizeProductSiteSpec } from "../packages/runtime-playground/src/product-site.js"

const execFileAsync = promisify(execFile)

// The reusable workflow exposes product_site and threads it to the request builder.
const workflow = await readFile(new URL("../.github/workflows/run-agent-task.yml", import.meta.url), "utf8")
assert.match(workflow, /\n      product_site:\n        description: .+\n        type: string\n        default: ""\n/)
assert.match(workflow, /PRODUCT_SITE: \$\{\{ inputs\.product_site \}\}/)
assert.match(workflow, /if: inputs\.product_site != '' && inputs\.product_site != '\{\}'\n\s+working-directory: \.wp-codebox-workflow\n\s+run: npx playwright install --with-deps chromium/)

// Request validation: absent stays absent, declared sites are normalized.
assert.equal(parseProductSiteInput(""), undefined)
assert.equal(parseProductSiteInput("{}"), undefined)
assert.deepEqual(parseProductSiteInput('{"plugins":["./plugins/demo/",{"path":"vendor/x","slug":"x","activate":false}],"start_url":"shop/","login_role":"subscriber"}'), {
  blueprint: {},
  plugins: ["plugins/demo", { path: "vendor/x", slug: "x", activate: false }],
  start_url: "/shop/",
  login_role: "subscriber",
})
assert.throws(() => parseProductSiteInput('{"plugins":["../outside"]}'), /without traversal/)
assert.throws(() => parseProductSiteInput('{"plugins":["/abs/path"]}'), /without traversal/)
assert.throws(() => parseProductSiteInput('{"start_url":"https://example.com/"}'), /site-relative/)
assert.throws(() => parseProductSiteInput('{"credentials":{"user":"admin"}}'), /unsupported fields/)

// The CLI tells the runtime package that product_page_view exists, without paths or blueprint.
const spec = normalizeProductSiteSpec({ plugins: ["plugins/demo"], start_url: "/shop/", login_role: "subscriber" }, { baseDirectory: "/tmp/workspace" })
assert.ok(spec)
const runInput = { runtime_task: { kind: "bundle", input: { schema: "wp-codebox/runtime-package-task/v1", input: { prompt: "x" } } } }
assert.deepEqual(withProductSiteRuntimeTask(runInput as never, spec).runtime_task, {
  kind: "bundle",
  input: { schema: "wp-codebox/runtime-package-task/v1", input: { prompt: "x", product_site: { enabled: true, start_url: "/shop/", login_role: "subscriber" } } },
})
assert.equal(withProductSiteRuntimeTask({} as never, spec).runtime_task, undefined)

// Upload staging copies real product-site PNG screenshots byte-for-byte and nothing else binary.
const root = await mkdtemp(join(tmpdir(), "wp-codebox-product-site-upload-"))
try {
  const codebox = join(root, ".codebox")
  const screenshots = join(codebox, "agent-task-artifacts", "product-site", "screenshots")
  await mkdir(screenshots, { recursive: true })
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 1, 2, 255, 254])])
  await writeFile(join(screenshots, "page-001.png"), png)
  await writeFile(join(screenshots, "page-002.png"), Buffer.from([0, 1, 2, 3]))
  await writeFile(join(screenshots, "notes.png"), png)
  await writeFile(join(root, "outside.png"), png)
  await symlink(join(root, "outside.png"), join(screenshots, "page-003.png"))
  const requestPath = join(codebox, "agent-task-request.json")
  const uploadPath = join(codebox, "agent-task-upload")
  const stage = async (request: Record<string, unknown>) => {
    await writeFile(requestPath, `${JSON.stringify(request)}\n`)
    await execFileAsync(process.execPath, [new URL("../.github/scripts/run-agent-task/prepare-agent-task-upload.mjs", import.meta.url).pathname], {
      cwd: root,
      env: { ...process.env, AGENT_TASK_WORKSPACE: root, AGENT_TASK_REQUEST_PATH: requestPath, AGENT_TASK_UPLOAD_PATH: uploadPath },
    })
    return join(uploadPath, ".codebox", "agent-task-artifacts", "product-site", "screenshots")
  }

  const staged = await stage({ schema: "wp-codebox/agent-task-workflow-request/v1", product_site: { blueprint: {}, plugins: [], start_url: "/" } })
  assert.deepEqual(await readFile(join(staged, "page-001.png")), png)
  for (const name of ["page-002.png", "notes.png", "page-003.png"]) {
    await assert.rejects(readFile(join(staged, name)), undefined, `${name} must not be uploaded`)
  }

  // Without product_site, screenshots are not part of the upload contract.
  const unstaged = await stage({ schema: "wp-codebox/agent-task-workflow-request/v1" })
  await assert.rejects(readFile(join(unstaged, "page-001.png")))
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log("product site workflow ok")
