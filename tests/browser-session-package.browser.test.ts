import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createRequire } from "node:module"
import { test } from "node:test"
import { promisify } from "node:util"

import { packageBrowserSession } from "../scripts/package-browser-session.js"

const run = promisify(execFile)

test("the browser-session package drives an existing site with only the app's Playwright", { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-browser-session-package-"))
  const server = createServer((request, response) => {
    if (request.url === "/save") return void response.writeHead(500, { "content-type": "application/json" }).end('{"message":"No room left."}')
    response.writeHead(200, { "content-type": "text/html" }).end(`<title>Settings</title><label>Tagline <input></label><button onclick="fetch('/save').then((r) => r.json()).then((j) => { document.querySelector('output').textContent = document.querySelector('input').value + ': ' + j.message })">Save</button><output></output>`)
  })
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")

  const archive = await packageBrowserSession(root)
  await run("tar", ["-xzf", archive, "-C", root])
  const app = join(root, "package")
  await mkdir(join(app, "node_modules"))
  await symlink(dirname(createRequire(import.meta.url).resolve("playwright/package.json")), join(app, "node_modules", "playwright"), "junction")
  const cli = async (...args: string[]) => JSON.parse((await run(process.execPath, [join(app, "dist", "cli.mjs"), ...args, "--json"])).stdout)
  const session = ["--registry", join(root, "registry"), "--session-id", "packaged"]
  t.after(async () => {
    await cli("browser-session", "close", ...session).catch(() => undefined)
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  })

  const opened = await cli("browser-session", "open", "--site-url", `http://127.0.0.1:${address.port}/`, "--artifacts", join(root, "artifacts"), "--allow-mutation", "--capture", "network,video", "--capture-failed-bodies", ...session)
  assert.equal(opened.status, "open", JSON.stringify(opened.error))
  const acted = await cli("browser-session", "act", ...session, "--steps-json", JSON.stringify([
    { kind: "fill", label: "Tagline", value: "Hello" },
    { kind: "click", role: "button", name: "Save" },
    { kind: "waitFor", selector: "text=Hello: No room left." },
  ]))
  assert.match(acted.text, /Hello: No room left\./)
  assert.deepEqual(acted.failed_requests.map((request: { status: number }) => request.status), [500])
  const failed = await cli("browser-session", "network", ...session, "--failed-only")
  assert.match(failed.records[0].responseTextPreview, /No room left/)
  const closed = await cli("browser-session", "close", ...session)
  assert.equal(closed.status, "closed")
  assert.ok(closed.video.size_bytes > 0)

  for (const args of [["browser-session", "open", "--playground"], ["recipe-run"]]) {
    await assert.rejects(cli(...args), ({ stdout }: { stdout: string }) => /full WP Codebox CLI/.test(stdout))
  }
})
