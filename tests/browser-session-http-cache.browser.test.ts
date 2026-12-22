import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"

const SCRIPT = `/*${"x".repeat(200_000)}*/`

test("repeat loads use the HTTP cache while requests stay routed", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-http-cache-"))
  const received: string[] = []
  const server = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" })
      res.end('<title>Cache</title><script src="/revalidate.js"></script><script src="/fresh.js"></script>')
      return
    }
    const cached = req.headers["if-none-match"] === '"v1"'
    received.push(`${req.url} ${cached ? 304 : 200}`)
    res.writeHead(cached ? 304 : 200, { "content-type": "text/javascript", etag: '"v1"', "cache-control": req.url === "/fresh.js" ? "max-age=600" : "no-cache" })
    res.end(cached ? undefined : SCRIPT)
  })
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const siteUrl = `http://127.0.0.1:${address.port}/`
  let session: Awaited<ReturnType<typeof openBrowserSession>> | undefined
  t.after(async () => {
    await session?.close().catch(() => undefined)
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  })
  session = await openBrowserSession({ target: existingSiteBrowserTarget(siteUrl), artifactsDirectory: root, startUrl: "/", capture: ["network"] })
  assert.deepEqual(received.sort(), ["/fresh.js 200", "/revalidate.js 200"])

  received.length = 0
  const repeat = await session.act([{ kind: "navigate", url: "/", waitFor: "load" }])
  assert.deepEqual(received, ["/revalidate.js 304"], "unchanged assets are revalidated or reused, not downloaded again")
  assert.ok(repeat.timing && repeat.timing.transfer_bytes < 10_000, JSON.stringify(repeat.timing))

  received.length = 0
  const blocked = await session.act([{ kind: "blockRequests", patterns: ["*.js"], scope: "session" }, { kind: "navigate", url: "/", waitFor: "load" }])
  assert.deepEqual(received, [])
  assert.equal(blocked.timing?.request_count, 3, "cached copies must not load past a new block")
})
