import assert from "node:assert/strict"
import test from "node:test"

import type { Page } from "playwright"

import { validateBrowserInteractionScript, type BrowserInteractionStep } from "../packages/runtime-core/src/index.js"
import { browserStepRecord, executeBrowserInteractionStep, runBrowserEvaluateSource } from "../packages/runtime-playground/src/browser-interactions.js"

test("a bare expression evaluates to its value", async () => {
  assert.equal(await runBrowserEvaluateSource("1 + 1"), 2)
})

test("an async IIFE with nested return statements and an await resolves to its value", async () => {
  const source = [
    "(async () => {",
    "  const value = await new Promise((resolve) => setTimeout(() => resolve('nested-return'), 10));",
    "  const pick = (flag) => { if (flag) { return value } return 'unused' };",
    "  return pick(true);",
    "})()",
  ].join("\n")
  assert.equal(await runBrowserEvaluateSource(source), "nested-return")
})

test("a multi-statement body with a top-level return returns its value", async () => {
  const source = "const total = 20 + 3;\nreturn total * 2;"
  assert.equal(await runBrowserEvaluateSource(source), 46)
})

test("a body with no return evaluates to undefined", async () => {
  const source = "const quiet = 'side-effect';\nquiet + 1;"
  assert.equal(await runBrowserEvaluateSource(source), undefined)
})

test("an expression that throws propagates the error", async () => {
  await assert.rejects(runBrowserEvaluateSource("Promise.reject(new Error('evaluate boom'))"), /evaluate boom/)
})

test("the runner stays self-contained when serialized for page.evaluate", async () => {
  const deserialized = new Function(`return (${runBrowserEvaluateSource.toString()})`)() as typeof runBrowserEvaluateSource
  assert.equal(await deserialized("1 + 1"), 2)
  assert.equal(await deserialized("const x = 'body'; return x;"), "body")
})

function evaluateStep(step: BrowserInteractionStep) {
  const page = { evaluate: (fn: (source: string) => unknown, source: string) => fn(source) } as unknown as Page
  return executeBrowserInteractionStep(page, step, "https://example.com", 1_000, async () => ({ path: "unused", isDefault: false }))
}

test("evaluate returns JSON step output without an assertion", async () => {
  assert.deepEqual(await evaluateStep({ kind: "evaluate", expression: "({ keys: ['posts'], omitted: undefined })", as: "query-cache" }), {
    evaluate: { as: "query-cache", result: { keys: ["posts"] }, bytes: 18, truncated: false },
  })
  assert.deepEqual(await evaluateStep({ kind: "evaluate", expression: "undefined" }), {
    evaluate: { result: null, bytes: 4, truncated: false },
  })
})

test("evaluate truncates serialized JSON by UTF-8 byte count", async () => {
  const step = { kind: "evaluate", expression: "'é🙂'" } as const
  assert.deepEqual((await evaluateStep({ ...step, maxResultBytes: 4 })).evaluate, { result: '"é', bytes: 8, truncated: true })
  assert.deepEqual((await evaluateStep({ ...step, maxResultBytes: 8 })).evaluate, { result: "é🙂", bytes: 8, truncated: false })
  assert.deepEqual((await evaluateStep({ kind: "evaluate", expression: "'x'.repeat(65536)" })).evaluate, {
    result: '"' + "x".repeat(65535), bytes: 65538, truncated: true,
  })
})

test("evaluate assertions still compare and record the full value, alongside step output", async () => {
  for (const [expected, passed] of [[12, true], [13, false]] as const) {
    const step = { kind: "evaluate", expression: "6 + 6", assert: expected, maxResultBytes: 1 } as const
    const outcome = await evaluateStep(step)
    const assertion = { kind: "evaluate", expression: step.expression, expected, actual: 12, passed }
    assert.deepEqual(outcome.assertion, assertion)
    assert.deepEqual(outcome.evaluate, { result: "1", bytes: 2, truncated: true })
    const record = browserStepRecord(0, step, passed ? "ok" : "failed", new Date().toISOString(), Date.now(), "https://example.com/", outcome)
    assert.deepEqual(record.assertion, assertion)
    assert.deepEqual(record.evaluate, outcome.evaluate)
  }
})

test("evaluate validates its expression, byte limit, and label", () => {
  const step = { kind: "evaluate", expression: "1 + 1" }
  assert.equal(validateBrowserInteractionScript([step, { ...step, maxResultBytes: 1 }, { ...step, maxResultBytes: 1048576, as: "x".repeat(100) }]).valid, true)
  assert.match(validateBrowserInteractionScript([{ kind: "evaluate" }]).issues[0].message, /requires expression/)
  for (const maxResultBytes of [0, 1048577, 1.5, "64", null]) {
    assert.match(validateBrowserInteractionScript([{ ...step, maxResultBytes }]).issues[0].message, /maxResultBytes must be an integer/)
  }
  for (const as of ["", " ", "x".repeat(101), 1, null]) {
    assert.match(validateBrowserInteractionScript([{ ...step, as }]).issues[0].message, /as must be a non-empty string/)
  }
})
