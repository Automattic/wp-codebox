import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { WorkspaceRecipe } from "@automattic/wp-codebox-core"
import { recipeWorkflowWaves, runRecipeProbeWave } from "../packages/cli/src/commands/recipe-browser-probe-groups.js"
import { recipeWorkflowSteps, validateWorkspaceRecipe } from "../packages/cli/src/recipe-validation.js"

const probe = (parallelGroup?: string) => ({ command: "wordpress.browser-probe", args: ["url=/"], parallelGroup })
const recipe: WorkspaceRecipe = {
  schema: "wp-codebox/workspace-recipe/v1",
  workflow: { before: [probe("home")], steps: [probe("home"), probe("home"), probe("home"), probe(), probe("home")], after: [probe("home")] },
}

test("groups respect workers, serial barriers, and workflow phases", () => {
  const steps = recipeWorkflowSteps(recipe)
  assert.deepEqual([...recipeWorkflowWaves(steps, 2)].map((wave) => wave.length), [1, 2, 1, 1, 1, 1])
  assert.deepEqual([...recipeWorkflowWaves(steps, undefined)].map((wave) => wave.length), steps.map(() => 1))
})

test("only independent Playground workflow probes can opt in", async () => {
  assert.deepEqual(await validateWorkspaceRecipe(recipe, "/tmp/recipe.json"), [])
  const invalid = { ...recipe, workflow: { steps: [{ command: "wordpress.wp-cli", args: ["command=option get home"], parallelGroup: "home" }] } }
  assert.ok((await validateWorkspaceRecipe(invalid, "/tmp/recipe.json")).some(({ code }) => code === "invalid-parallel-group"))
})

test("a wave overlaps, publishes outcomes in recipe order, and keeps the first required failure", async () => {
  const wave = [...recipeWorkflowWaves(recipeWorkflowSteps(recipe), 2)][1]
  const recorded: number[] = []
  const started: number[] = []
  const firstError = new Error("first probe failed")
  const secondError = new Error("second probe failed")
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  await assert.rejects(runRecipeProbeWave(wave, async ({ index }) => {
    started.push(index)
    if (index === 0) {
      await firstGate
      throw firstError
    }
    releaseFirst()
    throw secondError
  }, (_operation, work) => work(), async (step, outcome) => {
    recorded.push(step.index)
    assert.equal(outcome.status, "failed")
    throw outcome.error
  }), (error) => error === firstError)
  assert.deepEqual(started, [0, 1])
  assert.deepEqual(recorded, [0, 1])
})

test("a step timeout aborts only that probe", async () => {
  const wave = [...recipeWorkflowWaves(recipeWorkflowSteps(recipe), 2)][1]
  wave[0] = { ...wave[0], step: { ...wave[0].step, timeoutMs: 5 } }
  let siblingSignal: AbortSignal | undefined
  const outcomes: string[] = []
  await runRecipeProbeWave(wave, async ({ index }, signal) => {
    if (index === 0) await delay(10_000, undefined, { signal })
    else siblingSignal = signal
    return index
  }, (_operation, work) => work(), async (_step, outcome) => {
    outcomes.push(outcome.status)
    if (outcome.status === "failed") assert.match(String(outcome.error), /workflow\.steps\[0\]:wordpress\.browser-probe/)
  })
  assert.deepEqual(outcomes, ["failed", "completed"])
  assert.equal(siblingSignal?.aborted, false)
})
