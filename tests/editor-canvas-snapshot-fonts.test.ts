import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import test from "node:test"
import { chromium } from "playwright"

import { alignToWholePixels, loadLazyImages, openCanvasSnapshot, presentationSurfaceEvidence, presentationSurfaceGeometry, waitForCanvasContent } from "../packages/runtime-playground/src/editor-command-runners.js"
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

test("a surface at a fractional position is pictured like one on a whole pixel", async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 300, height: 300 } })
    const picture = async (above: string) => {
      await page.setContent(`<body style="margin:0"><div style="height:${above}"></div><main style="height:100px;background:#fff"><div style="height:20px;background:#000"></div></main>`)
      await alignToWholePixels(page, "main")
      return (await page.locator("main").screenshot()).toString("base64")
    }
    const whole = await picture("10px")
    for (const above of ["10.25px", "10.5px", "10.984375px", "33.333px"]) assert.equal(await picture(above), whole, above)
  } finally {
    await browser.close()
  }
})

test("a lazy image nobody can see is not a missing file, a broken one is", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/broken.png") return response.writeHead(404).end()
    response.writeHead(200, { "content-type": "text/html" }).end('<main>Copy<div style="width:200px;overflow:hidden;white-space:nowrap"><img src="/far.png" loading="lazy" width="50" height="50" style="margin-left:9000px"></div><img src="/broken.png" width="50" height="50"></main>')
  })
  const url = await listenLocalHttpServer(server)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(new URL("/", url).href, { waitUntil: "networkidle" })
    assert.equal((await presentationSurfaceEvidence(page, "main")).unresolvedAssets, 1)
  } finally {
    await browser.close()
    await closeHttpServer(server)
  }
})

test("lazy images below a normal window are in the picture of the page", async () => {
  const server = createServer((request, response) => {
    if (request.url?.endsWith(".svg")) return response.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect width="50" height="50"/></svg>')
    response.writeHead(200, { "content-type": "text/html" }).end('<main><div style="height:100vh"></div><div style="height:9000px"></div><img src="/below.svg" loading="lazy" width="50" height="50"><img src="/missing" loading="lazy" width="50" height="50"></main>')
  })
  const url = await listenLocalHttpServer(server)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } })
    await page.goto(new URL("/", url).href, { waitUntil: "networkidle" })
    const sizes = () => page.evaluate(() => Array.from(document.images, (image) => image.naturalWidth))
    assert.deepEqual(await sizes(), [0, 0])
    await loadLazyImages(page, 10_000)
    assert.deepEqual(await sizes(), [50, 0])
  } finally {
    await browser.close()
    await closeHttpServer(server)
  }
})
