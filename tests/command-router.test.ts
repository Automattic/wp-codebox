import assert from "node:assert/strict"
import { routeCliCommand } from "../packages/cli/src/command-router.js"

process.env.WP_CODEBOX_NO_JSPI_RESPAWN = "1"

const calls: string[] = []
const router = {
  printHelp: () => calls.push("printHelp"),
  boot: async () => 0,
  validateBlueprint: async () => 0,
  materializeReplayPackage: async () => 0,
  recipeRun: async () => 0,
  agentTaskRun: async (args: string[]) => {
    calls.push(`agentTaskRun:${args.join(" ")}`)
    return 7
  },
  runFuzzSuite: async () => 0,
  runWordPressWorkload: async () => 0,
  fuzzDescriptor: async (args: string[]) => {
    calls.push(`fuzzDescriptor:${args.join(" ")}`)
    return 5
  },
  fuzzReadiness: async () => 0,
  adversarialRun: async () => 0,
  adversarialReplay: async (args: string[]) => {
    calls.push(`adversarialReplay:${args.join(" ")}`)
    return 9
  },
  recipeValidate: async () => 0,
  recipeBuild: async () => 0,
  workspacePolicyCheck: async () => 0,
  artifactsVerify: async () => 0,
  artifactsApplyPreflight: async () => 0,
  artifactsBrowserMetrics: async () => 0,
  artifactsDiagnostics: async () => 0,
  artifactsTransferVerify: async () => 0,
  artifactsTransferProbes: async () => 0,
  artifactsExportLinks: async () => 0,
  artifactsBenchmark: async () => 0,
  artifactsDiscoverPartial: async () => 0,
  artifactsBenchResults: async () => 0,
  artifactsBenchCompare: async () => 0,
  benchMatrix: async () => 0,
  benchSummarize: async () => 0,
  benchCompare: async () => 0,
  runsStatus: async () => 0,
  runsArtifacts: async () => 0,
  runsCancel: async () => 0,
  browserSessionOpen: async () => 0,
  browserSessionAct: async (args: string[]) => {
    calls.push(`browserSessionAct:${args.join(" ")}`)
    return 4
  },
  browserSessionObserve: async () => 0,
  browserSessionStatus: async () => 0,
  browserSessionNetwork: async () => 0,
  browserSessionClose: async () => 0,
  browserSessionServe: async () => 0,
  videoRender: async (args: string[]) => {
    calls.push(`videoRender:${args.join(" ")}`)
    return 6
  },
  videoCompose: async (args: string[]) => {
    calls.push(`videoCompose:${args.join(" ")}`)
    return 8
  },
  targetProvision: async () => 0,
  mcpRenderClientConfigs: async () => 0,
  runtimeDescriptor: async (args: string[]) => {
    calls.push(`runtimeDescriptor:${args.join(" ")}`)
    return 3
  },
  commands: async () => 0,
  recipeSchema: async () => 0,
  doctor: async () => 0,
  cleanup: async () => 0,
  run: async () => 0,
}

const exitCode = await routeCliCommand(["run-agent-task", "--input-file", "task.json", "--json"], router)

assert.equal(exitCode, 7)
assert.deepEqual(calls, ["agentTaskRun:--input-file task.json --json"])

const runtimeDescriptorExitCode = await routeCliCommand(["runtime", "descriptor", "--json"], router)

assert.equal(runtimeDescriptorExitCode, 3)
assert.deepEqual(calls, ["agentTaskRun:--input-file task.json --json", "runtimeDescriptor:--json"])

const fuzzDescriptorExitCode = await routeCliCommand(["fuzz", "descriptor", "--json"], router)

assert.equal(fuzzDescriptorExitCode, 5)
assert.deepEqual(calls, ["agentTaskRun:--input-file task.json --json", "runtimeDescriptor:--json", "fuzzDescriptor:--json"])

const adversarialReplayExitCode = await routeCliCommand(["adversarial", "replay", "--recipe", "recipe.json", "--replay", "replay.json", "--json"], router)
assert.equal(adversarialReplayExitCode, 9)
assert.equal(calls.at(-1), "adversarialReplay:--recipe recipe.json --replay replay.json --json")

console.log("command-router contract passed")

const browserSessionActExitCode = await routeCliCommand(["browser-session", "act", "--session-id", "bs_1", "--steps-json", "[]"], router)
assert.equal(browserSessionActExitCode, 4)
assert.equal(calls.at(-1), "browserSessionAct:--session-id bs_1 --steps-json []")

const videoRenderExitCode = await routeCliCommand(["video", "render", "--artifacts", "recording", "--output", "demo.mp4"], router)
assert.equal(videoRenderExitCode, 6)
assert.equal(calls.at(-1), "videoRender:--artifacts recording --output demo.mp4")

const videoComposeExitCode = await routeCliCommand(["video", "compose", "--artifacts", "recording", "--spec", "edit.json", "--out", "demo"], router)
assert.equal(videoComposeExitCode, 8)
assert.equal(calls.at(-1), "videoCompose:--artifacts recording --spec edit.json --out demo")
