import assert from "node:assert/strict"
import test from "node:test"
import { validateBrowserInteractionScript } from "../packages/runtime-core/src/browser-interaction.js"
import { validateBrowserPresentation } from "../packages/runtime-playground/src/browser-presentation.js"

test("scroll steps validate supported destinations, offsets, and options", () => {
  assert.equal(validateBrowserInteractionScript([{ kind: "scroll", selector: "#target", behavior: "smooth", durationMs: 300, block: "center" }]).valid, true)
  assert.equal(validateBrowserInteractionScript([{ kind: "scroll", by: { x: 0, y: 400 }, behavior: "instant" }]).valid, true)
  assert.equal(validateBrowserInteractionScript([{ kind: "scroll", position: "sideways" }]).valid, false)
  assert.equal(validateBrowserInteractionScript([{ kind: "scroll", position: "bottom" }]).valid, true)
  assert.equal(validateBrowserInteractionScript([{ kind: "scroll", by: { x: "0", y: 2 } }]).valid, false)
})

test("tabSwitch accepts an optional duration in milliseconds or seconds", () => {
  assert.equal(validateBrowserInteractionScript([{ kind: "tabSwitch" }]).valid, true)
  for (const duration of ["0ms", "500ms", "1.5s"]) {
    assert.equal(validateBrowserInteractionScript([{ kind: "tabSwitch", duration }]).valid, true)
  }
  for (const duration of [500, null, "", "-1s", "1m", "NaNs"]) {
    assert.deepEqual(validateBrowserInteractionScript([{ kind: "tabSwitch", duration }]).issues, [
      { index: 0, message: "tabSwitch step duration must be a duration like 500ms or 2s" },
    ])
  }
})

test("presentation-json accepts an object and rejects non-objects", () => {
  assert.deepEqual(validateBrowserPresentation({ pointer: { enabled: true }, typing: { delayMs: 20 } }), { pointer: { enabled: true }, typing: { delayMs: 20 } })
  assert.throws(() => validateBrowserPresentation([]), /must be an object/)
})
