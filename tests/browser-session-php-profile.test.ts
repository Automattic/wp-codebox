import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { assertPhpProfileDirectory, BrowserSessionPhpProfile, type PhpProfileRequest } from "../packages/runtime-playground/src/browser-session-php-profile.js"
import { WORDPRESS_PHP_PROFILE_ID_HEADER, WORDPRESS_PHP_PROFILER_DATA, WORDPRESS_PHP_PROFILER_PLUGIN, wordpressPhpProfilerPlugin } from "../packages/runtime-playground/src/wordpress-php-profiler-plugin.js"

const fixtures = join(import.meta.dirname, "fixtures/php-profile-site")
const options = { timeout: 60_000, skip: spawnSync("php", ["-v"]).status !== 0 && "PHP is not installed" }

async function site(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wp-codebox-php-profile-")))
  const muPlugins = join(root, "wp-content/mu-plugins")
  await mkdir(join(root, "wp-content/plugins/slow-plugin"), { recursive: true })
  await mkdir(muPlugins)
  await copyFile(join(fixtures, "index.php"), join(root, "index.php"))
  await copyFile(join(fixtures, "slow-plugin.php"), join(root, "wp-content/plugins/slow-plugin/slow-plugin.php"))
  const probe = createServer()
  await new Promise<void>((ready) => probe.listen(0, "127.0.0.1", ready))
  const { port } = probe.address() as { port: number }
  await new Promise<void>((closed) => probe.close(() => closed()))
  // opcache could serve the state from before the plugin was installed or removed.
  const php = spawn("php", ["-d", "opcache.enable=0", "-S", `127.0.0.1:${port}`, "-t", root, join(root, "index.php")], { stdio: "ignore" })
  t.after(async () => {
    php.kill()
    await rm(root, { recursive: true, force: true })
  })
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`).then(async (response) => ({ id: response.headers.get(WORDPRESS_PHP_PROFILE_ID_HEADER) ?? undefined, headers: response.headers, body: await response.text() }))
  for (let attempt = 0; ; attempt++) {
    try { await get("/"); break } catch (error) { if (attempt > 100) throw error; await delay(50) }
  }
  return { root, muPlugins, get }
}

const callback = (request: PhpProfileRequest, name: string) => {
  const found = request.callbacks.find((entry) => entry.name === name)
  assert.ok(found, `${name} is missing from ${JSON.stringify(request.callbacks)}`)
  return found
}

test("attributes time and queries to the callback, endpoint, block, and plugin that spent them", options, async (t) => {
  const { muPlugins, get } = await site(t)
  const profile = new BrowserSessionPhpProfile([muPlugins], 60_000)
  await profile.start()
  const front = await get("/?private=1")
  const rest = await get("/rest")
  const ajax = await get("/wp-admin/admin-ajax.php?action=slow")
  const block = await get("/block")
  const thrown = await get("/throw")

  assert.equal(front.headers.get("x-removed-callback"), null, "removing a wrapped callback must still work")
  assert.equal(ajax.body, "ajax output")
  assert.equal(block.body, "block output")
  assert.equal(thrown.body, "caught")

  const summary = await profile.summary(rest.id)
  assert.equal(summary?.query_count, 3)
  assert.equal(summary?.top_sources[0].source, "plugin:slow-plugin")
  assert.equal(await profile.summary("../../etc/passwd"), undefined)

  const errors: string[] = []
  const result = await profile.finish(errors)
  assert.deepEqual(errors, [])
  assert.deepEqual([result.installed, result.request_count, result.truncated], [true, 5, false])
  const request = (id?: string) => {
    const found = result.requests.find((entry) => entry.id === id)
    assert.ok(found, `no profile for ${id}`)
    return found
  }

  const init = callback(request(front.id), "slow_plugin_init")
  assert.deepEqual([init.kind, init.source, init.hook, init.calls], ["hook", "plugin:slow-plugin", "init", 1])
  assert.ok(init.self_ms >= 39, String(init.self_ms))
  assert.equal(request(front.id).path, "/")
  assert.equal(request(front.id).skipped_callbacks, 1, "by-reference callbacks are left alone")
  assert.ok(callback(request(front.id), "load plugin:slow-plugin").self_ms >= 19)
  assert.ok(callback(request(front.id), "load theme:fixture-theme").self_ms >= 4)
  assert.deepEqual(request(front.id).http.map(({ ms: _ms, ...entry }) => entry), [{ method: "POST", host: "api.example.com", path: "/check", status: 204, source: "unattributed" }])

  const endpoint = callback(request(rest.id), "slow_plugin_rest")
  assert.deepEqual([endpoint.kind, endpoint.hook, endpoint.query_count], ["rest", "GET /fixture/v1/thing", 3])
  assert.deepEqual(request(rest.id).queries, [{ source: "plugin:slow-plugin", name: "slow_plugin_rest", sql: "SELECT * FROM wp_options WHERE option_name = ? AND id IN (?, ...)", count: 3, ms: 6 }])

  assert.equal(request(ajax.id).ajax_action, "slow")
  assert.ok(callback(request(ajax.id), "slow_plugin_ajax").self_ms >= 29, "a callback that exits is still timed")
  assert.deepEqual([callback(request(block.id), "slow_plugin_block").kind, callback(request(block.id), "slow_plugin_block").hook], ["block", "fixture/block"])
  assert.ok(callback(request(thrown.id), "slow_plugin_throws").self_ms >= 399)
  assert.ok(callback(request(thrown.id), "slow_plugin_after").self_ms < 399, "a thrown exception must not leak time into later callbacks")

  assert.doesNotMatch(JSON.stringify(result), /private|user:pass|token/)
  assert.deepEqual(await readdir(muPlugins), [])
  assert.equal((await get("/")).id, undefined)
})

test("installs into directories that appear after the session opens", options, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-php-profile-dirs-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const profile = new BrowserSessionPhpProfile([join(root, "sites/*")], 60_000)
  await profile.start()
  await mkdir(join(root, "sites/one"), { recursive: true })
  for (let attempt = 0; attempt < 50 && !(await readdir(join(root, "sites/one"))).includes(WORDPRESS_PHP_PROFILER_PLUGIN); attempt++) await delay(50)
  assert.deepEqual((await readdir(join(root, "sites/one"))).sort(), [WORDPRESS_PHP_PROFILER_PLUGIN, WORDPRESS_PHP_PROFILER_DATA].sort())
  const result = await profile.finish([])
  assert.deepEqual([result.installed, result.request_count], [true, 0])
  assert.deepEqual(await readdir(join(root, "sites/one")), [])
})

test("leaves another session's profiler alone, and replaces an expired one", options, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-php-profile-claim-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = new BrowserSessionPhpProfile([root], 60_000)
  await first.start()
  const second = new BrowserSessionPhpProfile([root], 60_000)
  await second.start()
  const errors: string[] = []
  assert.equal((await second.finish(errors)).installed, false)
  assert.match(errors.join("\n"), /^php-profile: could not install the profiler/)
  assert.equal((await readdir(root)).length, 2)
  await first.finish([])

  await mkdir(join(root, WORDPRESS_PHP_PROFILER_DATA))
  await writeFile(join(root, WORDPRESS_PHP_PROFILER_PLUGIN), wordpressPhpProfilerPlugin(1))
  const third = new BrowserSessionPhpProfile([root], 60_000)
  await third.start()
  const thirdErrors: string[] = []
  assert.equal((await third.finish(thirdErrors)).installed, true)
  assert.deepEqual(thirdErrors, [])
})

test("accepts only absolute directories with * as the whole last segment", () => {
  assert.doesNotThrow(() => assertPhpProfileDirectory("/site/wp-content/mu-plugins"))
  assert.doesNotThrow(() => assertPhpProfileDirectory("/studio/mu-plugins/*"))
  for (const pattern of ["wp-content/mu-plugins", "/studio/*/mu-plugins", "/studio/mu-*"]) assert.throws(() => assertPhpProfileDirectory(pattern), /PHP profile directory/)
  assert.throws(() => new BrowserSessionPhpProfile([], 1), /--php-profile-dir/)
})
