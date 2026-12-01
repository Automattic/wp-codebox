import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { getEventListeners } from "node:events"
import { test } from "node:test"
import { assertPlaywrightBrowserReady, playwrightBrowserChannel, playwrightBrowserLaunchArgs, playwrightBrowserProvenance, playwrightBrowserReadiness } from "../packages/runtime-playground/src/playwright-browser-provenance.js"

test("reports the lock-resolved Playwright Chromium provenance", async () => {
  const provenance = await playwrightBrowserProvenance({ channel: undefined })
  const manifest = JSON.parse(await readFile(resolve(import.meta.dirname, "..", "npm-shrinkwrap.json"), "utf8")) as { packages: Record<string, { version?: string }> }

  assert.equal(provenance.schema, "wp-codebox/playwright-browser-provenance/v1")
  assert.equal(provenance.playwrightVersion, manifest.packages["node_modules/playwright"]?.version)
  assert.equal(provenance.chromiumRevision, "1228")
  assert.equal(provenance.chromiumVersion, "149.0.7827.55")
  assert.ok(provenance.executablePath.length > 0)
  assert.equal(provenance.channel, "bundled")
  assert.equal(provenance.platform, process.platform)
  assert.equal(provenance.arch, process.arch)
  assert.equal(provenance.dependencyManifestSha256, createHash("sha256").update(await readFile(resolve(import.meta.dirname, "..", "npm-shrinkwrap.json"))).digest("hex"))
})

test("reports missing and present browser revisions without using the ambient cache", async () => {
  const provenance = await playwrightBrowserProvenance()
  const missing = await playwrightBrowserReadiness({ channel: undefined, executableExists: () => false })
  assert.equal(missing.status, "unavailable")
  assert.match(missing.reason ?? "", new RegExp(`revision ${provenance.chromiumRevision}`))
  assert.doesNotMatch(missing.reason ?? "", /\/home\/|\\Users\\|node_modules.*cache/)

  const present = await playwrightBrowserReadiness({ channel: undefined, executableExists: () => true })
  assert.deepEqual(present, { status: "ready" })
})

test("browser readiness aborts a pending provenance lookup and removes its listener", async () => {
  const controller = new AbortController()
  const pending = new Promise<never>(() => undefined)
  const readiness = playwrightBrowserReadiness({ signal: controller.signal, provenance: () => pending })
  assert.equal(getEventListeners(controller.signal, "abort").length, 1)
  controller.abort()
  await assert.rejects(readiness, /interrupted/)
  assert.equal(getEventListeners(controller.signal, "abort").length, 0)
})

test("reads the browser channel override from WP_CODEBOX_BROWSER_CHANNEL", () => {
  assert.equal(playwrightBrowserChannel({}), undefined)
  assert.equal(playwrightBrowserChannel({ WP_CODEBOX_BROWSER_CHANNEL: "  " }), undefined)
  assert.equal(playwrightBrowserChannel({ WP_CODEBOX_BROWSER_CHANNEL: "chrome" }), "chrome")
})

test("a configured browser channel does not require the bundled Chromium", async () => {
  const provenance = await playwrightBrowserProvenance({ channel: "chrome" })
  assert.equal(provenance.channel, "chrome")

  const readiness = await playwrightBrowserReadiness({ channel: "chrome", executableExists: () => false })
  assert.deepEqual(readiness, { status: "ready" })
})

test("bundled Chromium readiness is still enforced without a channel", async () => {
  const provenance = await playwrightBrowserProvenance({ channel: undefined })
  const readiness = await playwrightBrowserReadiness({ channel: undefined, provenance: async () => ({ ...provenance, executablePath: "/nonexistent/wp-codebox-chromium" }) })
  assert.equal(readiness.status, "unavailable")
  assert.match(readiness.reason ?? "", /Required Playwright Chromium .* is unavailable/)
})

test("asserting browser readiness skips the bundled executable check for a channel", async () => {
  const provenance = await assertPlaywrightBrowserReady({ channel: "chrome" })
  assert.equal(provenance.channel, "chrome")
})

test("browser launch args always disable HTTPS-First balanced mode", () => {
  assert.deepEqual(playwrightBrowserLaunchArgs(), ["--disable-features=HttpsFirstBalancedModeAutoEnable"])
  assert.deepEqual(playwrightBrowserLaunchArgs(["--mute-audio"]), ["--mute-audio", "--disable-features=HttpsFirstBalancedModeAutoEnable"])
})

test("browser launch args merge caller --disable-features values into one switch", () => {
  const args = playwrightBrowserLaunchArgs(["--disable-features=Foo,Bar", "--mute-audio", "--disable-features=Baz,HttpsFirstBalancedModeAutoEnable"])
  assert.deepEqual(args, ["--mute-audio", "--disable-features=HttpsFirstBalancedModeAutoEnable,Foo,Bar,Baz"])
  assert.equal(args.filter((arg) => arg.startsWith("--disable-features=")).length, 1)
})
