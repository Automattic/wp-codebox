import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import type { InitiatorFrame } from "../packages/runtime-playground/src/browser-session-initiator-recorder.js"
import { playwrightBrowserReadiness } from "../packages/runtime-playground/src/playwright-browser-provenance.js"

const exec = promisify(execFile)
const cli = resolve(import.meta.dirname, "../packages/cli/dist/index.js")
const bundle = `const transport = {"./lib/transport.ts"(e,t,n){
  return function send(url, depth = 16) { return depth ? send(url, depth - 1) : fetch(url); };
}}['./lib/transport.ts']();
const modules = {"./a/use-site.ts"(e,t,n){return transport('/api/site?source=a')},
  "./b/after-payment.ts":function(e,t,n){return (async function afterPayment(){await new Promise(resolve => setTimeout(resolve, 20)); return transport('/api/site?source=b')})()}};`

for (const capture of ["initiators", "network,initiators"]) test(`attributes duplicate requests with ${capture}`, { timeout: 60_000 }, async (t) => {
  const readiness = await playwrightBrowserReadiness()
  if (readiness.status === "unavailable") return t.skip(readiness.reason)
  const root = await mkdtemp(join(tmpdir(), "wp-codebox-session-initiators-"))
  const lookup = ["--registry", root, "--session-id", "initiators-test"]
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture.test").pathname
    res.setHeader("content-type", "text/html")
    res.setHeader("cache-control", "no-store")
    if (path === "/api/site") return res.end("OK")
    if (path === "/popup") return res.end(`<script>${bundle}
      addEventListener('message', async function checkout() {
        await Promise.all(Object.values(modules).map(async call => (await call()).text()));
        opener.postMessage('done', location.origin);
      }, { once: true });
    </script>`)
    res.end(`<title>Initiator fixture</title><button id="go">Fetch site</button><script>${bundle}
      const done = () => document.body.insertAdjacentHTML('beforeend', '<p id="done">Done</p>');
      document.querySelector('#go').onclick = async function checkout() {
        if (${capture.includes("network")}) {
          const popup = open('/popup');
          addEventListener('message', done, { once: true });
          // Let the session attach to the popup before starting its requests.
          setTimeout(() => popup.postMessage('start', location.origin), 500);
        } else {
          await Promise.all(Object.values(modules).map(async call => (await call()).text()));
          done();
        }
      };
    </script>`)
  })
  async function run(command: string, ...args: string[]) {
    const result = await exec(process.execPath, [cli, "browser-session", command, ...lookup, ...args, "--json"], { timeout: 40_000 })
    return JSON.parse(result.stdout)
  }
  let closed = false
  t.after(async () => {
    if (!closed) await run("close").catch(() => undefined)
    await new Promise<void>((done) => {
      server.close(() => done())
      server.closeAllConnections()
    })
    await rm(root, { recursive: true, force: true })
  })
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const opened = await run("open", "--site-url", `http://127.0.0.1:${address.port}`, "--url", "/?script=private#fragment", "--artifacts", root, "--capture", capture, "--initiator-ignore", "lib/transport")
  assert.equal(opened.status, "open", JSON.stringify(opened))
  assert.deepEqual((await run("status")).info.initiator_ignore, ["lib/transport"])
  const act = await run("act", "--steps-json", JSON.stringify([
    { kind: "click", selector: "#go" }, { kind: "waitFor", selector: "#done", timeoutMs: 5_000 },
  ]))
  assert.equal(act.ok, true, JSON.stringify(act))
  const duplicate = act.timing.duplicate_requests.find(({ path }: { path: string }) => path === "/api/site")
  assert.equal(duplicate?.count, 2, JSON.stringify(act.timing))
  assert.deepEqual(duplicate.initiators.map(({ initiator, count }: { initiator: string; count: number }) => [initiator.split(" ")[0], count]).sort(), [
    ["./a/use-site.ts", 1], ["./b/after-payment.ts", 1],
  ])
  const slow = act.timing.slowest_requests.filter(({ path }: { path: string }) => path === "/api/site")
  assert.equal(slow.length, 2)
  for (const { initiator, caller_chain } of slow) {
    const caller = initiator.split(" ")[0]
    assert.ok(["./a/use-site.ts", "./b/after-payment.ts"].includes(caller))
    assert.ok(caller_chain.startsWith(`./lib/transport.ts > ${caller}`), caller_chain)
  }
  assert.deepEqual((await run("observe")).timing.duplicate_requests, [])
  const result = await run("close")
  closed = true
  assert.equal(result.errors, undefined, JSON.stringify(result.errors))
  if (capture.includes("network")) {
    const network = (await readFile(join(root, result.files.network), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const api = network.filter((record) => new URL(record.url).pathname === "/api/site")
    assert.equal(api.length, 2)
    assert.ok(api.every((record) => record.initiator?.length && record.initiator[0].url.endsWith("/popup")))
  } else assert.equal(result.files.network, undefined)
  assert.equal(result.files.request_initiators, "browser-session/request-initiators.json")
  const status = await run("status")
  assert.equal(status.close.files.request_initiators, result.files.request_initiators)
  assert.deepEqual(status.info.initiator_ignore, ["lib/transport"])
  const artifact = JSON.parse(await readFile(join(root, result.files.request_initiators), "utf8"))
  const endpoint = artifact.endpoints.find(({ path }: { path: string }) => path === "/api/site")
  assert.equal(endpoint.count, 2)
  assert.deepEqual(endpoint.initiators.map(({ initiator, count }: { initiator: string; count: number }) => [initiator.split(" ")[0], count]).sort(), [
    ["./a/use-site.ts", 1], ["./b/after-payment.ts", 1],
  ])
  for (const { initiator, caller_chain } of endpoint.initiators) {
    assert.ok(caller_chain.startsWith(`./lib/transport.ts > ${initiator.split(" ")[0]}`), caller_chain)
  }
  const stacks: InitiatorFrame[][] = endpoint.initiators.flatMap(({ examples }: { examples: InitiatorFrame[][] }) => examples)
  assert.ok(stacks.some((stack) => stack.some((frame) => frame.async)), JSON.stringify(stacks))
  for (const stack of stacks) {
    assert.ok(stack.length > 0 && stack.length <= 24)
    assert.equal(stack[0].module, "./lib/transport.ts")
    assert.equal(stack[0].frames, 17)
    for (const frame of stack) assert.doesNotMatch(JSON.stringify(frame), /[?#]|private|fragment/)
  }
})
