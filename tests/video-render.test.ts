import assert from "node:assert/strict"
import test from "node:test"
import { demoClickLeadMs, demoEncodeArgs, demoLoadCuts, demoTrimmedTime } from "../packages/runtime-playground/src/video-edit.js"

test("trimming removes the opening load and later transitions but keeps authored waits and in-page clicks", () => {
  const recorded = [
    { kind: "navigate", videoOffsetMs: { startMs: 0, endMs: 5000 } },
    { kind: "annotate", videoOffsetMs: { startMs: 5000, endMs: 5010 } },
    { kind: "waitFor", waitFor: "duration", videoOffsetMs: { startMs: 5010, endMs: 7010 } },
    { kind: "click", videoOffsetMs: { startMs: 7010, endMs: 26000 } },
    { kind: "waitFor", waitFor: "duration", videoOffsetMs: { startMs: 26000, endMs: 26900 } },
    { kind: "waitFor", waitFor: "load", videoOffsetMs: { startMs: 26900, endMs: 48000 } },
    { kind: "click", videoOffsetMs: { startMs: 48000, endMs: 49000 } },
    { kind: "expect", videoOffsetMs: { startMs: 49000, endMs: 49100 } },
  ]
  const cuts = demoLoadCuts(recorded, 600)
  assert.deepEqual(cuts, [[0, 5600], [7610, 26000], [26900, 48000]])
  assert.equal(demoTrimmedTime(49100, cuts), 49100 - 5600 - 18390 - 21100)
  assert.equal(demoTrimmedTime(3000, cuts), 0, "a time inside the initial lead-in maps to the clean opening frame")
  assert.equal(demoTrimmedTime(6000, cuts), 400, "marker/still timestamps shift by the removed lead-in")
  assert.equal(demoTrimmedTime(9500, cuts), 2010, "a time inside a later cut maps to the splice")
  assert.deepEqual(demoLoadCuts([{ kind: "annotate", videoOffsetMs: { startMs: 2500, endMs: 2510 } }]), [[0, 2500]])
  assert.deepEqual(demoLoadCuts([{ kind: "navigate" }]), [])
})

test("a navigating click can keep its cursor glide and click feedback before the load is cut", () => {
  const clickNav = [
    { kind: "navigate", videoOffsetMs: { startMs: 0, endMs: 100 } },
    { kind: "click", videoOffsetMs: { startMs: 4000, endMs: 6000 } },
    { kind: "waitFor", waitFor: "load", videoOffsetMs: { startMs: 6000, endMs: 6200 } },
  ]
  const lead = demoClickLeadMs({ motion: { moveDurationMs: 600 }, clickFeedback: { enabled: true } })
  assert.equal(lead, 850)
  assert.deepEqual(demoLoadCuts(clickNav, 500, lead), [[0, 600], [5350, 6200]])
  assert.deepEqual(demoLoadCuts(clickNav, 500), [[0, 600], [4500, 6200]])
  assert.equal(demoClickLeadMs(undefined), 250)
  assert.equal(demoClickLeadMs({ motion: { moveDurationMs: 600 }, clickFeedback: false }), 600)
})

test("encoding applies trim, scale and fps filters to a silent faststart H.264 MP4", () => {
  assert.equal(demoEncodeArgs("in.webm", "out.mp4", {}, [[600, 5000]])[6], "select='not(between(t,0.600,5.000))',setpts=N/FRAME_RATE/TB,format=yuv420p")
  assert.deepEqual(demoEncodeArgs("in.webm", "out.mp4", { size: { width: 1080, height: 1920 }, fps: 30 }), [
    "-y", "-v", "error", "-i", "in.webm", "-vf", "scale=1080:1920:flags=lanczos,fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-movflags", "+faststart", "-an", "-abort_on", "empty_output", "out.mp4",
  ])
  assert.equal(demoEncodeArgs("in.webm", "out.mp4", { fps: 24 })[6], "fps=24,format=yuv420p")
})
