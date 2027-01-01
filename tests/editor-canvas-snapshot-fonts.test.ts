import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"

import { openCanvasSnapshot, presentationSurfaceGeometry, waitForCanvasContent } from "../packages/runtime-playground/src/editor-command-runners.js"
import { closeHttpServer, listenLocalHttpServer } from "../packages/runtime-playground/src/preview-server.js"

// Playwright's own icon font: any real web font will do.
const viewer = join(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), "lib/vite/traceViewer")
const font = await readFile(join(viewer, (await readdir(viewer)).find((name) => name.endsWith(".ttf"))!))

test("the canvas copy loads the site's web fonts", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/font") return response.writeHead(200, { "content-type": "font/ttf" }).end(font)
    response.writeHead(200, { "content-type": "text/html" }).end("<p>the live editor page</p>")
  })
  const url = await listenLocalHttpServer(server)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await openCanvasSnapshot(page, new URL("/wp-admin/post.php?post=4&action=edit", url).href, "<head><style>@font-face{font-family:Own;src:url(/font)}</style></head><p style=\"font-family:Own\">copy</p>", 10_000)
    assert.equal(await page.textContent("p"), "copy")
    assert.deepEqual(await page.evaluate(() => [...document.fonts].map((face) => face.status)), ["loaded"])
  } finally {
    await browser.close()
    await closeHttpServer(server)
  }
})

test("a page with an inline SVG on its top level can be compared", async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<main><svg class="sprite"></svg><p>copy</p></main>')
    assert.deepEqual((await presentationSurfaceGeometry(page, "main")).children.map((child) => child.className), ["sprite", ""])
  } finally {
    await browser.close()
  }
})

test("the editor is pictured after its template parts have loaded", async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const spinner = '<svg class="components-spinner" width="16" height="16"></svg>'
    // The first part brings a menu that loads in turn.
    await page.setContent(`<main>${spinner}</main><script>
      const main = document.querySelector("main"), spinner = main.innerHTML
      setTimeout(() => { main.innerHTML = "<header>Shop</header>" }, 300)
      setTimeout(() => { main.innerHTML = "<header>Shop" + spinner + "</header>" }, 400)
      setTimeout(() => { main.innerHTML = "<header>Shop<nav>Menu</nav></header>" }, 700)
    </script>`)
    assert.equal(await waitForCanvasContent(page.locator("main"), 10_000), true)
    assert.equal(await page.textContent("main"), "ShopMenu")
    // One that never loads does not hold the capture forever.
    await page.setContent(`<main>${spinner}</main>`)
    assert.equal(await waitForCanvasContent(page.locator("main"), 300), false)
  } finally {
    await browser.close()
  }
})
