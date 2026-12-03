import { cpus } from "node:os"
import type { RuntimeWorkerCount } from "@automattic/wp-codebox-core"
import type { RecipeWorkflowStepRef } from "../recipe-validation.js"
import { RecipeRunTimeoutError, bestEffortTimeout, watchRecipeOperation } from "./recipe-run-output.js"

/** Split consecutive probes in the same phase into bounded waves. */
export function* recipeWorkflowWaves(steps: RecipeWorkflowStepRef[], workers: RuntimeWorkerCount | undefined): Generator<RecipeWorkflowStepRef[]> {
  const limit = workers === "auto" ? Math.max(1, cpus().length - 1) : workers ?? 1
  for (let index = 0; index < steps.length;) {
    const first = steps[index++]
    const wave = [first]
    if (first.step.parallelGroup) {
      while (wave.length < limit && index < steps.length) {
        const next = steps[index]
        if (next.phase !== first.phase || next.step.parallelGroup !== first.step.parallelGroup) break
        wave.push(next)
        index++
      }
    }
    yield wave
  }
}

export function recipeWorkflowOperation({ phase, index, step }: RecipeWorkflowStepRef): string {
  return `workflow.${phase}[${index}]:${step.command}`
}

export async function runRecipeProbeWave<T>(
  wave: RecipeWorkflowStepRef[],
  execute: (step: RecipeWorkflowStepRef, signal: AbortSignal) => Promise<T>,
  run: (operation: string, work: () => Promise<void>) => Promise<void>,
  record: (step: RecipeWorkflowStepRef, outcome: ProbeOutcome<T>) => Promise<void>,
): Promise<void> {
  const controller = new AbortController()
  const startedAtMs = Date.now()
  const outcomes: Array<ProbeOutcome<T> | undefined> = []
  let waveFailure: { error: unknown } | undefined
  try {
    await run(`workflow.${wave[0].phase}.parallel:${wave[0].step.parallelGroup}`, async () => {
      await Promise.all(wave.map(async (step, index) => {
        const stepController = new AbortController()
        const signal = AbortSignal.any([controller.signal, stepController.signal])
        const execution = Promise.resolve().then(() => execute(step, signal))
        try {
          const result = step.step.timeoutMs === undefined ? await execution : await watchRecipeOperation(recipeWorkflowOperation(step), execution, startedAtMs, step.step.timeoutMs)
          outcomes[index] = { status: "completed", result }
        } catch (error) {
          outcomes[index] = { status: "failed", error, startedAtMs, finishedAtMs: Date.now() }
          if (error instanceof RecipeRunTimeoutError) {
            stepController.abort()
            // Give an aborted probe a bounded window to close its context and flush evidence.
            await bestEffortTimeout(execution.catch(() => undefined), 2_000)
          }
        }
      }))
    })
  } catch (error) {
    waveFailure = { error }
    controller.abort()
  }

  // Publish in recipe order, even when a later probe completes or fails first.
  const finishedAtMs = Date.now()
  let firstRequiredFailure: { error: unknown } | undefined
  for (const [index, step] of wave.entries()) {
    const outcome = outcomes[index] ?? { status: "failed", error: waveFailure?.error, startedAtMs, finishedAtMs }
    try {
      await record(step, outcome)
    } catch (error) {
      firstRequiredFailure ??= { error }
    }
  }
  if (waveFailure) throw waveFailure.error
  if (firstRequiredFailure) throw firstRequiredFailure.error
}

type ProbeOutcome<T> = { status: "completed"; result: T } | { status: "failed"; error: unknown; startedAtMs: number; finishedAtMs: number }
