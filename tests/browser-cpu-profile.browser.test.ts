import assert from "node:assert/strict"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { runBrowserActionsCommand } from "../packages/runtime-playground/src/browser-actions-runner.js"
import { runBrowserProbeCommand } from "../packages/runtime-playground/src/browser-probe-runner.js"
import type { BrowserCpuProfile, BrowserCpuProfileSummary } from "../packages/runtime-playground/src/browser-cpu-profile.js"
import type { PlaygroundCliServer } from "../packages/runtime-playground/src/preview-server.js"
import { wordpressRuntimeSpec } from "../scripts/test-kit.js"

const runtimeSpec = wordpressRuntimeSpec({ commands: ["wordpress.browser-probe", "wordpress.browser-actions"] })
const SCRIPT_SECRET = "cpu-script-secret-token"
const PAGE_SECRET = "cpu-page-secret-nonce"
const BUSY_SCRIPT = `function wpCodeboxBusyLoop() {
  const until = performance.now() + 400
  let value = 0
  while (performance.now() < until) {
    for (let index = 0; index < 100000; index += 1) value = (value * 31 + index) % 1000003
  }
  return value
}
window.__busyResult = wpCodeboxBusyLoop()
`

test("capture=cpu-profile writes a redacted profile and attributes self time to the busy script", async () => {
  const fixture = await cpuProfileFixture()
  const artifactRoot = await mkdtemp(join(tmpdir(), "wp-codebox-browser-cpu-profile-"))
  const plainRoot = await mkdtemp(join(tmpdir(), "wp-codebox-browser-cpu-profile-plain-"))
  const actionsRoot = await mkdtemp(join(tmpdir(), "wp-codebox-browser-cpu-profile-actions-"))
  try {
    const result = await runBrowserProbeCommand({
      artifactRoot,
      runtimeSpec,
      server: fixture.server,
      spec: { command: "wordpress.browser-probe", args: [`url=/?nonce=${PAGE_SECRET}`, "capture=cpu-profile", "assert=metric:cpuProfile.jsMs>=100", "assert=metric:cpuProfile.samples>0", "timeout=20s"] },
    })
    assert.equal(result.artifact.files.cpuProfile, "files/browser/cpu-profile.cpuprofile")
    assert.equal(result.artifact.files.cpuProfileSummary, "files/browser/cpu-profile-summary.json")
    assert.equal(result.artifact.summary.assertions?.passed, 2)
    assert.ok((result.artifact.summary.cpuProfile?.jsMs ?? 0) >= 100)

    const rawProfile = await readFile(join(artifactRoot, "files/browser/cpu-profile.cpuprofile"), "utf8")
    const rawSummary = await readFile(join(artifactRoot, "files/browser/cpu-profile-summary.json"), "utf8")
    const profile = JSON.parse(rawProfile) as BrowserCpuProfile
    const summary = JSON.parse(rawSummary) as BrowserCpuProfileSummary
    assert.ok(Array.isArray(profile.nodes) && profile.nodes.length > 0)
    assert.ok((profile.samples?.length ?? 0) > 0)
    assert.equal(profile.samples?.length, profile.timeDeltas?.length)
    assert.ok(profile.nodes.some((node) => node.callFrame.functionName === "wpCodeboxBusyLoop"))

    assert.equal(summary.schema, "wp-codebox/browser-cpu-profile-summary/v1")
    assert.equal(summary.samplingIntervalUs, 100)
    assert.equal(summary.totals.samples, profile.samples?.length)
    assert.ok(summary.totals.jsMs >= 100)
    assert.ok(summary.totals.profiledMs >= summary.totals.jsMs)
    assert.equal(summary.scripts[0]?.url, `${fixture.server.serverUrl}/busy.js`)
    assert.match(summary.functions[0]?.function ?? "", /^wpCodeboxBusyLoop @ http:\/\/127\.0\.0\.1:\d+\/busy\.js:\d+$/)
    assert.ok(summary.windows.length >= 2)
    assert.equal(summary.windows[0]?.from, "profile-start")
    assert.equal(summary.windows.at(-1)?.to, "profile-end")

    for (const raw of [rawProfile, rawSummary]) {
      assert.doesNotMatch(raw, new RegExp(SCRIPT_SECRET))
      assert.doesNotMatch(raw, new RegExp(PAGE_SECRET))
    }

    const plain = await runBrowserProbeCommand({
      artifactRoot: plainRoot,
      runtimeSpec,
      server: fixture.server,
      spec: { command: "wordpress.browser-probe", args: ["url=/", "capture=console", "timeout=20s"] },
    })
    assert.equal(plain.artifact.files.cpuProfile, undefined)
    assert.equal(plain.artifact.summary.cpuProfile, undefined)
    await assert.rejects(access(join(plainRoot, "files/browser/cpu-profile.cpuprofile")))

    const actions = await runBrowserActionsCommand({
      artifactRoot: actionsRoot,
      runtimeSpec,
      server: fixture.server,
      spec: { command: "wordpress.browser-actions", args: [`url=/?nonce=${PAGE_SECRET}`, "capture=steps,cpu-profile"] },
    })
    assert.equal(actions.artifact.files.cpuProfileSummary, "files/browser/cpu-profile-summary.json")
    const actionsSummary = JSON.parse(await readFile(join(actionsRoot, "files/browser/cpu-profile-summary.json"), "utf8")) as BrowserCpuProfileSummary
    assert.equal(actionsSummary.scripts[0]?.url, `${fixture.server.serverUrl}/busy.js`)
  } finally {
    await fixture.close()
    await Promise.all([artifactRoot, plainRoot, actionsRoot].map((root) => rm(root, { recursive: true, force: true })))
  }
})

async function cpuProfileFixture(): Promise<{ server: PlaygroundCliServer; close(): Promise<void> }> {
  const httpServer = createServer((request, response) => {
    if (request.url?.startsWith("/busy.js")) {
      response.setHeader("content-type", "text/javascript")
      response.end(BUSY_SCRIPT)
      return
    }
    response.setHeader("content-type", "text/html")
    response.end(`<!doctype html><title>cpu profile</title><script>window.__inline = [1, 2, 3].map((value) => value * 2)</script><script src="/busy.js?token=${SCRIPT_SECRET}"></script><main>ready</main>`)
  })
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
  const address = httpServer.address()
  assert(address && typeof address === "object")
  const server = {
    serverUrl: `http://127.0.0.1:${address.port}`,
    playground: { async run() { return { text: "", exitCode: 0 } } },
    async [Symbol.asyncDispose]() {},
  } satisfies PlaygroundCliServer
  return {
    server,
    close: () => new Promise<void>((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve())),
  }
}
