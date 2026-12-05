import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"

import { createHostToolRegistry } from "../packages/runtime-core/src/index.js"
import { PHP_HOST_TOOL_CALL_SCHEMA, executePhpHostToolCall, parsePhpHostToolCallMessage } from "../packages/runtime-playground/src/php-host-tool-bridge.js"
import { PRODUCT_PAGE_VIEW_SCHEMA, PRODUCT_PAGE_VIEW_TOOL, normalizeProductSitePath, normalizeProductSiteSpec, startProductSite, type ProductSiteSession } from "../packages/runtime-playground/src/product-site.js"

const PLUGIN_PHP = `<?php
/**
 * Plugin Name: Product Site Fixture
 */
add_action( 'wp_body_open', static function () {
	echo '<main id="fixture"><h1>Fixture Storefront</h1><p>Hello from the product plugin.</p>';
	echo '<a href="/sample-page/">Sample page</a> <a href="https://example.com/outside">Outside</a>';
	echo '<form id="fixture-form" method="post" action="/"><label for="fixture-email">Email address</label><input id="fixture-email" name="email" type="email" value="a@example.com"><button type="submit">Subscribe</button></form>';
	echo '<p>Posted: ' . esc_html( get_option( 'product_site_fixture_posted', 'no' ) ) . '</p></main>';
	if ( isset( $_GET['autosubmit'] ) ) {
		echo '<script>document.getElementById("fixture-form").submit();fetch("/wp-json/wp/v2/posts",{method:"POST"});</script>';
	}
} );
add_action( 'init', static function () {
	if ( 'POST' === ( $_SERVER['REQUEST_METHOD'] ?? '' ) && isset( $_POST['email'] ) ) {
		update_option( 'product_site_fixture_posted', 'yes' );
	}
} );
`

let root: string
let workspace: string
let artifacts: string
let session: ProductSiteSession

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wp-codebox-product-site-"))
  workspace = join(root, "workspace")
  artifacts = join(root, "artifacts")
  await mkdir(join(workspace, "plugins", "product-fixture"), { recursive: true })
  await writeFile(join(workspace, "plugins", "product-fixture", "product-fixture.php"), PLUGIN_PHP)
  const spec = normalizeProductSiteSpec({ blueprint: {}, plugins: ["plugins/product-fixture"], start_url: "/" }, { baseDirectory: workspace })
  assert.ok(spec)
  session = await startProductSite(spec, { artifactsDirectory: artifacts })
})

after(async () => {
  await session?.close()
  await rm(root, { recursive: true, force: true })
})

test("product_site is optional and validated", () => {
  assert.equal(normalizeProductSiteSpec(undefined), undefined)
  assert.equal(normalizeProductSiteSpec({}), undefined)
  assert.throws(() => normalizeProductSiteSpec({ plugins: ["../escape"] }, { baseDirectory: "/tmp/workspace" }), /inside the caller workspace/)
  assert.throws(() => normalizeProductSiteSpec({ password: "x" }), /unsupported fields/)
  assert.throws(() => normalizeProductSiteSpec({ login_role: "Admin Role" }), /role slug/)
  assert.equal(normalizeProductSitePath("about/?x=1"), "/about/?x=1")
  assert.throws(() => normalizeProductSitePath("https://example.com/"), /site-relative/)
  assert.throws(() => normalizeProductSitePath("//example.com/"), /site-relative/)
})

test("product_page_view returns the real page text and stages a screenshot", async () => {
  const view = await session.viewPage("/")
  assert.equal(view.schema, PRODUCT_PAGE_VIEW_SCHEMA)
  assert.equal(view.status, 200)
  assert.match(view.text, /Hello from the product plugin\./)
  assert.ok(view.outline.some((entry) => entry.level === 1 && entry.text === "Fixture Storefront"))
  assert.ok(view.interactive.some((element) => element.kind === "link" && element.label === "Sample page" && element.href === "/sample-page/"))
  assert.ok(view.interactive.some((element) => element.kind === "link" && element.label === "Outside" && element.href === "external"))
  assert.ok(view.interactive.some((element) => element.kind === "button" && element.label === "Subscribe"))
  assert.ok(view.interactive.some((element) => element.kind === "field" && element.label === "Email address" && element.type === "email"))
  assert.equal(view.screenshot?.artifact_path, "product-site/screenshots/page-001.png")
  const png = await readFile(join(artifacts, view.screenshot!.artifact_path))
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  assert.equal((await stat(join(artifacts, view.screenshot!.artifact_path))).size, view.screenshot!.bytes)
  assert.deepEqual(session.screenshots(), ["product-site/screenshots/page-001.png"])
})

test("sandbox PHP reaches the viewer only through the php_bridge host tool", async () => {
  const registry = createHostToolRegistry([session.hostTool()])
  const message = parsePhpHostToolCallMessage(JSON.stringify({ schema: PHP_HOST_TOOL_CALL_SCHEMA, tool: PRODUCT_PAGE_VIEW_TOOL, input: { path: "/" } }))
  assert.ok(message)
  const result = await executePhpHostToolCall(message, registry) as Record<string, any>
  assert.equal(result.status, "ok")
  assert.match(result.output.text, /Hello from the product plugin\./)
  assert.equal(result.output.screenshot.artifact_path, "product-site/screenshots/page-002.png")

  const rejected = await executePhpHostToolCall({ schema: PHP_HOST_TOOL_CALL_SCHEMA, tool: PRODUCT_PAGE_VIEW_TOOL, input: { path: "https://example.com/" } }, registry) as Record<string, any>
  assert.notEqual(rejected.status, "ok")

  const unbridged = createHostToolRegistry([{ ...session.hostTool(), runtime: {} }])
  const unavailable = await executePhpHostToolCall(message, unbridged) as Record<string, any>
  assert.equal(unavailable.status, "error")
  assert.equal(unavailable.error.code, "host-tool-unavailable")
})

test("the viewer is read-only: form posts never reach the site", async () => {
  // The page submits its form and fires a fetch POST on load; the browser
  // route aborts every non-GET request so site state never changes.
  await session.viewPage("/?autosubmit=1")
  const view = await session.viewPage("/")
  assert.match(view.text, /Posted: no/)
})
