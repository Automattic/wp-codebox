import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createRuntime } from "@automattic/wp-codebox-core"
import { executeRecipeWorkflowStep, recipeBrowserEvidence, recipeStepFailure } from "../packages/cli/src/commands/recipe-run-workflow-evidence.js"
import { runRecipeProbeWave } from "../packages/cli/src/commands/recipe-browser-probe-groups.js"
import { createPlaygroundRuntimeBackend } from "../packages/runtime-playground/src/index.js"

test("recipe probes share Chromium, isolate contexts and captures, and keep failures per step", async () => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-recipe-probes-"))
  let releaseGroupedRequests!: () => void
  const bothGroupedRequests = new Promise<void>((resolve) => { releaseGroupedRequests = resolve })
  let groupedRequests = 0
  const diagnostics = new Map<string, string>()
  const upstream = createServer(async (request, response) => {
    if (!["/first", "/second", "/third"].includes(request.url ?? "")) {
      response.writeHead(404).end()
      return
    }
    const name = request.url!.slice(1)
    if (name !== "first") {
      if (++groupedRequests === 2) releaseGroupedRequests()
      await bothGroupedRequests
    }
    if (name !== "first") {
      const probeId = request.headers.cookie?.match(/wp_codebox_browser_probe=([a-f0-9]{32})/)?.[1]
      if (probeId) diagnostics.set(`/wordpress/wp-content/wp-codebox-browser-diagnostics-${probeId}.jsonl`, JSON.stringify({
        schema: "wp-codebox/browser-wordpress-diagnostic-record/v1", classification: "php-fatal", message: `diagnostic for ${name}`,
      }))
    }
    response.writeHead(name === "first" ? 200 : 500, { "content-type": "text/html", "set-cookie": `visited=${name}; Path=/` })
    const isolated = !request.headers.cookie?.includes("visited=")
    response.end(`<title>${name}</title><h1>${name}</h1>${isolated ? '<p id="fresh">fresh</p>' : ""}<script>console.log('${name}')</script>`)
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  assert.ok(address && typeof address !== "string")
  const runtime = await createRuntime({
    backend: "wordpress-playground",
    artifactsDirectory: root,
    environment: { kind: "wordpress", workers: 2, version: "mounted", phpVersion: "8.3", assets: { wordpressDirectory: root }, blueprint: { steps: [] } },
    policy: { network: "deny", filesystem: "sandbox", commands: ["wordpress.browser-probe"], secrets: "none", approvals: "never" },
    metadata: { recipe: {} },
  }, createPlaygroundRuntimeBackend({ cliModule: { async runCLI() {
    return {
      serverUrl: `http://127.0.0.1:${address.port}`,
      playground: {
        async run() { return { text: "", exitCode: 0 } },
        readFileAsText(path) { return diagnostics.get(path) ?? "" },
        unlink(path) { diagnostics.delete(path) },
      },
      async [Symbol.asyncDispose]() {},
    }
  } } }))

  const steps = ["first", "second", "third"].map((name, index) => ({
    phase: "steps" as const, index,
    step: { command: "wordpress.browser-probe", parallelGroup: index > 0 ? "home" : undefined,
      args: [`url=/${name}`, "assert=exists:#fresh", `assert=text:h1 contains ${name === "third" ? "missing" : name}`, "timeout=10s"] },
  }))
  try {
    const executions = [await executeRecipeWorkflowStep(runtime, steps[0], root)]
    const failures: Array<{ index: number; error: unknown }> = []
    await runRecipeProbeWave(steps.slice(1), (step, signal) => executeRecipeWorkflowStep(runtime, step, root, undefined, root, undefined, [], undefined, signal), (_operation, work) => work(), async (step, outcome) => {
      if (outcome.status === "completed") executions.push(outcome.result)
      else failures.push({ index: step.index, error: outcome.error })
    })
    assert.deepEqual(executions.map((execution) => execution.recipeStepIndex), [0, 1])
    assert.deepEqual(failures.map((failure) => failure.index), [2])
    assert.match(String(failures[0].error), /assertion failed/)
    const failure = recipeStepFailure(steps[2], failures[0].error, Date.now())
    assert.match(JSON.stringify(failure.error), /files\/browser\/probe-\d+\/summary\.json/)

    const bundle = await runtime.collectArtifacts({ includeLogs: true, includeObservations: false })
    const events = (await readFile(bundle.eventsPath!, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.equal(events.filter((event) => event.type === "runtime.recipe-probe-browser.launched").length, 1)
    const probeStarts = events.filter((event) => event.type === "runtime.command.started")
    const probeFinishes = events.filter((event) => event.type === "runtime.command.finished")
    assert.equal(probeFinishes.length, 3)
    assert.equal(groupedRequests, 2)
    assert.ok(probeStarts[2].timestamp < probeFinishes[1].timestamp, "grouped command timings overlap")

    const evidence = await recipeBrowserEvidence(bundle, executions)
    assert.deepEqual(evidence.map((item) => item.index), [0, 1])
    assert.equal(new Set(evidence.map((item) => item.summaryFile?.path)).size, 2)
    for (const [index, name] of ["first", "second", "third"].entries()) {
      const dir = join(bundle.directory, `files/browser/probe-${index + 1}`)
      const summary = JSON.parse(await readFile(join(dir, "summary.json"), "utf8"))
      assert.ok(summary.finalUrl.endsWith(`/${name}`))
      assert.match(await readFile(join(dir, "console.jsonl"), "utf8"), new RegExp(name))
      assert.match(await readFile(join(dir, "network.jsonl"), "utf8"), new RegExp(`/${name}`))
      assert.ok((await readFile(join(dir, "screenshot.png"))).length > 0)
      assert.equal(summary.assertions.failed, name === "third" ? 1 : 0)
      if (name !== "first") {
        const log = JSON.parse(await readFile(join(dir, "wordpress-diagnostics.json"), "utf8"))
        assert.deepEqual(log.diagnostics.map(({ message }: { message: string }) => message), [`diagnostic for ${name}`])
      }
    }
    assert.equal(diagnostics.size, 0)
  } finally {
    releaseGroupedRequests()
    await runtime.destroy()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
