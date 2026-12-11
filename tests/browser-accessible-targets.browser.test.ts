import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { validateBrowserInteractionScript, type BrowserInteractionStep } from "../packages/runtime-core/src/browser-interaction.js"
import { runBrowserActionsCommand } from "../packages/runtime-playground/src/browser-actions-runner.js"
import { existingSiteBrowserTarget } from "../packages/runtime-playground/src/browser-site-target.js"
import { openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { wordpressRuntimeSpec } from "../scripts/test-kit.js"

const ambiguous: BrowserInteractionStep = { kind: "click", selector: ".start" }
const mixed: BrowserInteractionStep = { ...ambiguous, role: "button", name: "Start" }
const matchList = /strict mode violation:[\s\S]*nth: 0, role: button, name: "Start with Blank site"[\s\S]*nth: 1, role: link, name: "Start with Template"/
const journey: BrowserInteractionStep[] = [
  { kind: "click", role: "button", name: "Start with Blank site", exact: true },
  { kind: "expect", role: "button", name: "Blank chosen", exact: true },
  { kind: "fill", label: "Port", exact: true, value: "889" },
  { kind: "type", role: "textbox", name: "Port", exact: true, value: "0" },
  { kind: "press", label: "Port", exact: true, key: "Enter" },
  { kind: "hover", role: "button", name: "Start with Blank", nth: 0 },
  { kind: "select", label: "Theme", value: "dark" },
  { kind: "scroll", role: "heading", name: "Details", behavior: "instant" },
  { kind: "annotate", shape: "highlight", role: "heading", name: "Details" },
  { kind: "annotate", shape: "label", text: "Look here", anchor: { role: "heading", name: "Details" } },
  { kind: "waitFor", role: "status", name: "Result", exact: true },
  { kind: "expect", role: "button", name: "Ready 8890 dark", exact: true },
  { ...ambiguous, nth: 1 },
  { kind: "expect", role: "button", name: "Template chosen", exact: true },
  { kind: "drag", from: { role: "button", name: "Template chosen" }, to: { label: "Drop area" } },
  { kind: "expect", role: "button", name: "Dropped", exact: true },
]

test("target validation rejects mixed modes and malformed modifiers", () => {
  assert.equal(validateBrowserInteractionScript(journey).valid, true)
  for (const step of [
    mixed,
    { kind: "hover", role: "button", name: "Save", text: "Save" },
    { kind: "fill", selector: "input", label: "Port", value: "8890" },
    { kind: "waitFor", label: "Port", waitFor: "selector:input" },
    { kind: "scroll", label: "Port", position: "bottom" },
    { kind: "annotate", shape: "label", text: "Callout", label: "Port", anchor: { selector: "input" } },
    { kind: "drag", role: "button", name: "Start", from: "button", to: { x: 20, y: 50 } },
  ]) assert.match(validateBrowserInteractionScript([step]).issues[0]?.message ?? "", /cannot combine targeting modes/)
  for (const step of [
    { kind: "click", role: "button" },
    { kind: "click", name: "Save" },
    { kind: "click", role: "button", name: "Save", exact: "true" },
    { kind: "fill", label: "Port", value: "8890", nth: 1.5 },
    { kind: "press", key: "Enter", nth: 0 },
  ]) assert.equal(validateBrowserInteractionScript([step]).valid, false)
  assert.equal(validateBrowserInteractionScript([{ kind: "screenshot", name: "finished" }]).valid, true)
})

test("browser-session act and browser-actions share accessible targets and match diagnostics", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-accessible-targets-"))
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(`<!doctype html>
      <button class="start" aria-labelledby="blank-name" onclick="document.querySelector('#result').textContent = 'Blank chosen'">Create</button>
      <button aria-label="Start with Blank site preview">Preview</button>
      <span id="blank-name">Start with Blank site</span>
      <a class="start" href="#details" aria-label="Start with Template" onclick="document.querySelector('#result').textContent = 'Template chosen'">Use template</a>
      <label>Port <input onkeydown="if (event.key === 'Enter') document.querySelector('output').textContent = this.value"></label>
      <input aria-label="Port details">
      <label>Theme <select onchange="document.querySelector('#result').textContent = 'Ready ' + document.querySelector('output').textContent + ' ' + this.value"><option>Light</option><option value="dark">Dark</option></select></label>
      <output aria-label="Result"></output><button id="result">Not ready</button>
      <div aria-label="Drop area" style="width: 100px; height: 40px; background: #eee" onmouseup="document.querySelector('#result').textContent = 'Dropped'">Drop here</div>
      <h2 id="details" style="margin-top: 1500px">Details</h2>`)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert(address && typeof address === "object")
  const target = existingSiteBrowserTarget(`http://127.0.0.1:${address.port}`)

  await t.test("browser-session act", async () => {
    const session = await openBrowserSession({ target, artifactsDirectory: join(root, "session"), startUrl: "/", allowMutation: true })
    try {
      await assert.rejects(session.act([mixed]), /cannot combine targeting modes/)
      const failure = await session.act([{ ...ambiguous, kind: "expect" }])
      assert.equal(failure.ok, false)
      assert.match(failure.error ?? "", matchList)
      const first = await session.act(journey.slice(0, 8))
      assert.equal(first.ok, true, first.error)
      const result = await session.act(journey.slice(8))
      assert.equal(result.ok, true, result.error)
      assert.match(result.text, /Dropped/)
    } finally {
      await session.close()
    }
  })

  await t.test("browser-actions steps-json", async () => {
    const command = "wordpress.browser-actions"
    const run = (name: string, steps: BrowserInteractionStep[]) => runBrowserActionsCommand({
      artifactRoot: join(root, name),
      runtimeSpec: wordpressRuntimeSpec({ commands: [command] }),
      target,
      spec: { command, args: [`steps-json=${JSON.stringify([{ kind: "navigate", url: "/" }, ...steps])}`, "capture=steps", "allow-mutation=true"] },
    })
    await assert.rejects(run("mixed", [mixed]), /cannot combine targeting modes/)
    await assert.rejects(run("ambiguous", [ambiguous]), matchList)
    await run("actions", journey)
  })
})
