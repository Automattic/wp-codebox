import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"

const CLI = resolve(import.meta.dirname, "..", "packages", "cli", "dist", "index.js")
const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [CLI, "browser-session", ...args, "--json"])).stdout)

const PAGE = `<title>Contract</title><meta name="viewport" content="width=device-width"><style>body{height:3000px}</style>
<label>Name <input id="name"></label><label>Pick <select id="pick"><option>One<option>Two</select></label>
<button>Save</button><div id="from" draggable="true">From</div><div id="to">To</div>`

/** A step of every kind, in an order that works on PAGE. */
const STEPS = [
  { kind: "navigate", url: "/?again" }, { kind: "back" }, { kind: "forward" }, { kind: "reload" },
  { kind: "click", role: "button", name: "Save" }, { kind: "hover", text: "Save" }, { kind: "fill", label: "Name", value: "A" }, { kind: "type", selector: "#name", value: "B" },
  { kind: "select", label: "Pick", value: "Two" }, { kind: "press", key: "Tab" }, { kind: "drag", selector: "#from", to: { selector: "#to" } }, { kind: "scroll", by: { x: 0, y: 200 } },
  { kind: "waitFor", waitFor: "duration", duration: "10ms" }, { kind: "pause", durationMs: 10 }, { kind: "expect", selector: "#to", state: "visible" }, { kind: "inspect", selector: "#to" },
  { kind: "screenshot", name: "point" }, { kind: "annotate", shape: "caption", text: "Hello" }, { kind: "blockRequests", patterns: ["*nothing*"] }, { kind: "unblockRequests" },
  { kind: "apiRequest", url: "/" }, { kind: "evaluate", expression: "[innerWidth, navigator.language, Intl.DateTimeFormat().resolvedOptions().timeZone, 'ontouchstart' in window]" },
]

test("a session does what its contract says, and takes the options it lists", { timeout: 120_000 }, async (t) => {
  const contract = await cli("describe")
  const named = new Set(contract.steps.flatMap(({ fields }: { fields: string[] }) => fields))
  assert.deepEqual([...named].filter((field) => !contract.fields[field as string]?.description), [], "every field a step takes is described")
  assert.deepEqual(STEPS.map(({ kind }) => kind).sort(), contract.steps.map(({ kind }: { kind: string }) => kind).sort(), "this test runs every step there is")
  for (const step of STEPS) {
    const { fields, required } = contract.steps.find(({ kind }: { kind: string }) => kind === step.kind)
    const used = Object.keys(step).filter((key) => key !== "kind")
    assert.deepEqual(used.filter((field) => !fields.includes(field)), [], step.kind)
    assert.deepEqual(required.filter((field: string) => !used.includes(field)), [], step.kind)
  }

  const root = await mkdtemp(join(tmpdir(), "wp-codebox-contract-"))
  const server = createServer((_, response) => response.writeHead(200, { "content-type": "text/html" }).end(PAGE))
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const session = ["--registry", join(root, "registry"), "--session-id", "contract"]
  t.after(async () => {
    await cli("close", ...session).catch(() => undefined)
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  })
  const open = (options: object, ...flags: string[]) => cli("open", "--site-url", `http://127.0.0.1:${address.port}/`, "--artifacts", join(root, "artifacts"), "--allow-mutation", "--allow-evaluate", "--options-json", JSON.stringify(options), ...session, ...flags)

  for (const [options, problem] of [[{ speed: 2 }, /no option speed/], [{ viewport: { width: 5, height: 900 } }, /width must be/], [{ record: "yes" }, /record must be/], [{ locale: "x; y" }, /locale is not valid/]] as const) {
    await assert.rejects(open(options), ({ stdout }: { stdout: string }) => problem.test(stdout))
  }

  // find_slow_code needs a WordPress; tests/browser-session-php-profile.test.ts covers the capture.
  const options = { viewport: { width: 500, height: 700 }, mobile: true, locale: "nl-NL", timezone: "Europe/Amsterdam", record: true, cursor: true, profile: true }
  assert.deepEqual(Object.keys(contract.options).filter((name) => !(name in options)), ["find_slow_code"])
  const opened = await open({ ...options, find_slow_code: null })
  assert.equal(opened.status, "open", JSON.stringify(opened.error))
  let last
  for (let index = 0; index < STEPS.length; index += contract.limits.steps_per_act) {
    last = await cli("act", ...session, "--steps-json", JSON.stringify(STEPS.slice(index, index + contract.limits.steps_per_act)))
    assert.equal(last.ok, true, JSON.stringify(last.error))
  }
  assert.deepEqual(last.steps.at(-1).output.result, [500, "nl-NL", "Europe/Amsterdam", true])
  const closed = await cli("close", ...session)
  assert.ok(closed.video.size_bytes > 0)
  assert.ok(closed.files.cpu_profile)
})
