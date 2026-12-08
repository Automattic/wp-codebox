import assert from "node:assert/strict"
import { runCliEntrypoint } from "../packages/cli/src/cli-main.js"

// Error output loads lazily, so wait for the exit callback instead of a fixed tick.
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
}

const originalExitCode = process.exitCode
const originalStderrWrite = process.stderr.write.bind(process.stderr)
let stderr = ""
let hijackedStderr = ""

process.exitCode = undefined
;(process.stderr.write as typeof process.stderr.write) = ((chunk: unknown, ..._args: unknown[]) => {
  stderr += String(chunk)
  return true
}) as typeof process.stderr.write

try {
  runCliEntrypoint(["agent-task-run"], async () => {
    ;(process.stderr.write as typeof process.stderr.write) = ((chunk: unknown, ..._args: unknown[]) => {
      hijackedStderr += String(chunk)
      return true
    }) as typeof process.stderr.write
    return new Promise<number>(() => undefined)
  })
  process.emit("beforeExit", 0)
  await waitFor(() => stderr.length > 0)

  assert.equal(process.exitCode, 1)
  assert.match(stderr, /did not settle before the Node\.js event loop drained/)
  assert.equal(hijackedStderr, "")
} finally {
  process.stderr.write = originalStderrWrite
  process.exitCode = originalExitCode
}

const exits: number[] = []
process.exitCode = undefined
runCliEntrypoint(["doctor"], async () => 7, (code) => {
  exits.push(code)
  return undefined as never
})
await new Promise((resolve) => setImmediate(resolve))
assert.deepEqual(exits, [7])
assert.equal(process.exitCode, 7)

const rejectedExits: number[] = []
stderr = ""
process.exitCode = undefined
;(process.stderr.write as typeof process.stderr.write) = ((chunk: unknown, ..._args: unknown[]) => {
  stderr += String(chunk)
  return true
}) as typeof process.stderr.write
try {
  runCliEntrypoint(["doctor"], async () => {
    throw new Error("boom")
  }, (code) => {
    rejectedExits.push(code)
    return undefined as never
  })
  await waitFor(() => rejectedExits.length > 0)
  assert.deepEqual(rejectedExits, [1])
  assert.equal(process.exitCode, 1)
  assert.match(stderr, /boom/)
} finally {
  process.stderr.write = originalStderrWrite
  process.exitCode = originalExitCode
}

console.log("cli-unsettled-command-smoke: ok")
