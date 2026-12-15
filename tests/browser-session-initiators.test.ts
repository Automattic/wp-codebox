import assert from "node:assert/strict"
import { test } from "node:test"
import { parseOpenOptions } from "../packages/cli/src/commands/browser-session.js"
import { BROWSER_SESSION_CAPTURES } from "../packages/runtime-playground/src/browser-session-capture.js"
import { compileBrowserBodyUrlPattern } from "../packages/runtime-playground/src/browser-network-capture.js"
import { collapseInitiatorFrames } from "../packages/runtime-playground/src/browser-session-initiator-recorder.js"
import { duplicateRequests, initiatorCallerChain, initiatorLabel, requestInitiatorEndpoints } from "../packages/runtime-playground/src/browser-session-initiator-summary.js"
import { indexWebpackModules, resolveWebpackModule } from "../packages/runtime-playground/src/browser-session-webpack-modules.js"

function resolveAtFetch(source: string) {
  const lines = source.split("\n")
  const line = lines.findIndex((text) => text.includes("fetch"))
  return resolveWebpackModule(indexWebpackModules(source), line, lines[line].indexOf("fetch"))
}

test("resolves named webpack factories by their nearest preceding key", () => {
  assert.equal(resolveAtFetch('{"./one.ts"(a,b,c){fetch()}}'), "./one.ts")
  assert.equal(resolveAtFetch('{"../two.ts":function(a,b,c){\n fetch()}}'), "../two.ts")
  assert.equal(resolveAtFetch('{"./one.ts"(){},"./node_modules/three.js":(a,b,c)=>{fetch()}}'), "./node_modules/three.js")
  assert.equal(resolveAtFetch('fetch(); {"./one.ts"(){}}'), undefined)
  assert.equal(resolveAtFetch('fetch();'), undefined)
  assert.equal(resolveAtFetch('{"./bad\nkey.js"(){fetch()}}'), undefined)
  const path = `../${"x".repeat(297)}`
  assert.equal(resolveAtFetch(`{"${path}"(){fetch()}}`), path)
  assert.equal(resolveAtFetch(`{"${path}x"(){fetch()}}`), undefined)
})

const frame = { function: "load", url: "https://example.test/bundle.js", line: 1, column: 5 }

test("collapses consecutive module and script runs before applying the 24-frame cap", () => {
  const transport = { ...frame, module: "./transport.ts" }
  const first = { ...frame, url: "https://example.test/loader.js" }
  const modules = Array.from({ length: 25 }, (_, i) => ({ ...frame, module: `./${i}.ts` }))
  const collapsed = collapseInitiatorFrames([
    transport, ...Array.from({ length: 16 }, () => ({ ...transport, function: "send", line: 2, column: 7 })),
    { ...transport, async: "postMessage" }, { ...transport, async: "timer" },
    first, { ...first, function: "next" }, frame, transport,
    ...modules.slice(0, 20), { ...modules[19], async: "timer" }, ...modules.slice(20),
  ])
  assert.deepEqual(collapsed, [
    { ...transport, frames: 19, async: "postMessage" }, { ...first, frames: 2 }, frame, transport,
    ...modules.slice(0, 19), { ...modules[19], frames: 2, async: "timer" },
  ])
  assert.equal(collapsed.length, 24)
  assert.deepEqual(transport, { ...frame, module: "./transport.ts" })
})

test("labels prefer application modules and fall back to the first script location", () => {
  const dependency = { ...frame, module: "./node_modules/lib/index.js" }
  assert.equal(initiatorLabel([dependency, { ...frame, module: "./store.ts" }]), "./store.ts load")
  assert.equal(initiatorLabel([dependency, frame]), "https://example.test/bundle.js:1")
  assert.equal(initiatorLabel([]), undefined)
})

test("labels skip matching substrings and fall back when all application frames are ignored", () => {
  const transport = { ...frame, module: "./lib/transport.ts" }
  const caller = { ...frame, module: "./query.ts" }
  const loader = { ...frame, url: "https://example.test/loader.js" }
  assert.equal(initiatorLabel([loader, transport, caller], ["lib/transport"]), "./query.ts load")
  assert.equal(initiatorLabel([loader, transport, caller], ["lib/transport", "query"]), "./lib/transport.ts load")
  assert.equal(initiatorLabel([loader, frame], ["loader.js"]), "https://example.test/bundle.js:1")
  assert.equal(initiatorLabel([loader, frame], ["example.test"]), "https://example.test/loader.js:1")
})

test("caller chain keeps the first four distinct application modules in stack order", () => {
  const frames = [frame, ...["./transport.ts", "./node_modules/lib/index.js", "./helper.ts", "./transport.ts", "./store.ts", "./query.ts", "./app.ts"]
    .map((module) => ({ ...frame, module }))]
  assert.equal(initiatorCallerChain(frames), "./transport.ts > ./helper.ts > ./store.ts > ./query.ts")
  assert.equal(initiatorCallerChain([frame]), "")
})

test("groups by endpoint, sorts by frequency then duration, and caps groups and stacks", () => {
  const sample = { method: "GET", host: "example.test", path: "/api", duration_ms: 10 }
  const common = { ...sample, frames: [{ ...frame, module: "./common.ts" }] }
  const samples = [
    ...Array.from({ length: 6 }, (_, i) => ({ ...sample, frames: [{ ...frame, module: `./${i}.ts` }] })),
    common, common, common, common,
    { ...sample, method: "POST" }, { ...sample, host: "other.test" },
    ...Array.from({ length: 201 }, (_, i) => ({ ...sample, path: `/api/${i}`, duration_ms: i })).flatMap((entry) => [entry, entry]),
  ]
  const duplicates = duplicateRequests(samples)
  assert.equal(duplicates.length, 10)
  assert.equal(duplicates[0].path, "/api")
  assert.equal(duplicates[0].count, 10)
  assert.equal(duplicates[0].total_duration_ms, 100)
  assert.equal(duplicates[0].initiators.length, 5)
  assert.deepEqual(duplicates[0].initiators[0], { initiator: "./common.ts load", count: 4 })
  assert.equal(duplicates[1].path, "/api/200")
  assert.deepEqual(duplicates[1].initiators, [{ initiator: null, count: 2 }])
  assert.equal(duplicateRequests(samples.slice(0, 12)).length, 1)
  const endpoints = requestInitiatorEndpoints(samples)
  assert.equal(endpoints.length, 200)
  assert.equal(endpoints[0].max_duration_ms, 10)
  assert.equal(endpoints[0].initiators[0].examples.length, 3)
  assert.equal(endpoints[0].initiators[0].caller_chain, "./common.ts")
  assert.equal(endpoints[1].initiators[0].caller_chain, "")
})

test("CLI accepts initiators and initiator-ignore in comma-separated and repeated forms", () => {
  const defaults = {
    BROWSER_SESSION_CAPTURES,
    BROWSER_SESSION_DEFAULT_IDLE_TTL_MS: 60_000,
    BROWSER_SESSION_DEFAULT_MAX_LIFETIME_MS: 120_000,
    compileBrowserBodyUrlPattern,
    parseBrowserVideoSize: () => undefined,
  }
  assert.deepEqual(parseOpenOptions(["--capture=network,initiators", "--capture", "performance"], defaults).capture, ["network", "initiators", "performance"])
  assert.deepEqual(parseOpenOptions(["--capture", "network", "--capture", "initiators"], defaults).capture, ["network", "initiators"])
  assert.deepEqual(parseOpenOptions(["--capture", "initiators", "--initiator-ignore", "lib/transport, wpcom.js/", "--initiator-ignore=proxy"], defaults).initiatorIgnore,
    ["lib/transport", "wpcom.js/", "proxy"])
})
