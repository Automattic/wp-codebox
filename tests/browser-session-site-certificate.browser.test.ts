import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"

test("a session accepts the site's own certificate and no other", { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-certificate-"))
  const servers: Server[] = []
  t.after(async () => {
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
    await rm(root, { recursive: true, force: true })
  })
  /** An https server with a self-signed certificate of its own. */
  async function serve(name: string, body: () => string) {
    const [key, certificate] = [join(root, `${name}.key`), join(root, `${name}.crt`)]
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", key, "-out", certificate], { stdio: "ignore" })
    const cert = await readFile(certificate, "utf8")
    const server = createServer({ key: await readFile(key), cert }, (_, response) => response.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" }).end(body()))
    servers.push(server)
    await new Promise<void>((ready) => server.listen(0, "localhost", ready))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    return { cert, url: `https://localhost:${address.port}/` }
  }
  const other = await serve("other", () => "other")
  const site = await serve("site", () => `<title>Site</title><output></output><script>fetch("${other.url}").then(() => "accepted", () => "refused").then((text) => { document.querySelector("output").textContent = "Other certificate " + text })</script>`)
  const open = (siteCertificate?: string) => openBrowserSession({ target: existingSiteBrowserTarget(site.url), artifactsDirectory: join(root, siteCertificate ? "trusted" : "untrusted"), startUrl: "/", ...(siteCertificate ? { siteCertificate } : {}) })

  await assert.rejects(open(), /ERR_CERT/)
  const session = await open(site.cert)
  try {
    const page = await session.act([{ kind: "waitFor", selector: "text=Other certificate" }])
    assert.match(page.text, /Other certificate refused/)
  } finally {
    await session.close()
  }
})
