import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { PNG } from "pngjs"

import { openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"
import type { BrowserElementInspection } from "../packages/runtime-playground/src/browser-element-inspection.js"

// A red card with a blue menu on top of it, which fades in like the editor's menus. #badge really does cover a quarter of the menu.
const PAGE = `<title>Menu</title><style>
  body { margin: 0 } #card { position: absolute; z-index: 5; width: 200px; height: 200px; background: rgb(255, 0, 0) }
  #layer { position: absolute; z-index: 10; isolation: isolate } #menu { width: 200px; height: 200px; background: rgb(0, 0, 255); opacity: 0; transition: opacity 1s linear }
  #menu.open { opacity: 1 } #badge { position: absolute; z-index: 20; width: 100px; height: 100px; background: rgb(0, 255, 0); display: none }
  #spinner { display: none; position: absolute; top: 300px; width: 20px; height: 20px; background: black; animation: spin 0.7s linear infinite } @keyframes spin { to { transform: rotate(360deg) } }
</style><div id="card"></div><div id="layer"><div id="menu" role="menu" aria-label="Reactions"></div></div><div id="badge"></div><div id="spinner"></div>
<div style="position:absolute;top:400px"><button onclick="document.querySelector('#menu').classList.add('open')">Open</button><button onclick="document.querySelector('#badge').style.display = 'block'">Badge</button><button onclick="document.querySelector('#spinner').style.display = 'block'">Load</button></div>`

test("screenshots wait for a menu to finish opening, and inspect says what covers it", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-inspect-"))
  const server = createServer((_request, response) => void response.writeHead(200, { "content-type": "text/html" }).end(PAGE))
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const session = await openBrowserSession({ target: existingSiteBrowserTarget(`http://127.0.0.1:${address.port}/`), artifactsDirectory: root, startUrl: "/" })
  t.after(async () => {
    await session.close().catch(() => undefined)
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  })
  const inspect = { kind: "inspect", role: "menu", name: "Reactions" } as const
  const inspected = (observation: Awaited<ReturnType<typeof session.act>>) => observation.steps.at(-1)?.output as BrowserElementInspection

  const opened = await session.act([{ kind: "click", role: "button", name: "Open" }], { screenshot: true })
  assert.equal(opened.screenshot?.settled, true)
  const image = PNG.sync.read(await readFile(join(root, opened.screenshot!.artifact_path)))
  const pixel = (image.width * 150 + 150) * 4
  assert.deepEqual([...image.data.subarray(pixel, pixel + 3)], [0, 0, 255], "the card behind the menu does not show through")

  const clear = inspected(await session.act([inspect]))
  assert.deepEqual([clear.hit_test.covered, clear.opacity, clear.rect.width], [0, 1, 200])
  assert.deepEqual(clear.stacking.map(({ element, z_index: z }) => [element, z]), [["div#menu.open[role=menu][aria-label=Reactions]", "auto"], ["div#layer", "10"]])

  const covered = inspected(await session.act([{ kind: "click", role: "button", name: "Badge" }, inspect]))
  assert.deepEqual(covered.hit_test, { points: 400, covered: 0.25, by: [{ element: "div#badge", share: 0.25 }] })

  const loading = await session.act([{ kind: "click", role: "button", name: "Load" }], { screenshot: true })
  assert.equal(loading.screenshot?.settled, false, "a page that never stops moving is captured, and says so")
})
