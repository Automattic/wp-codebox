import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { wantsJsonOutput } from "./json-output-flag.js"

const packageRequire = createRequire(import.meta.url)

function readCliVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(packageRequire.resolve("../package.json"), "utf8")) as { version?: unknown }
    return typeof manifest.version === "string" ? manifest.version : "0.0.0-unknown"
  } catch {
    return "0.0.0-unknown"
  }
}

const CLI_VERSION = readCliVersion()

type CliCommandHandler = (args: string[]) => Promise<number>

const cliCommandRoutes = {
  boot: "boot",
  "validate-blueprint": "validateBlueprint",
  "materialize-replay-package": "materializeReplayPackage",
  "recipe-run": "recipeRun",
  "agent-task-run": "agentTaskRun",
  "run-agent-task": "agentTaskRun",
  "run-fuzz-suite": "runFuzzSuite",
  "fuzz-minimize-case": "fuzzMinimizeCase",
  "run-wordpress-workload": "runWordPressWorkload",
  "wordpress-source": "wordpressSource",
  fuzz: {
    descriptor: "fuzzDescriptor",
    readiness: "fuzzReadiness",
    capabilities: "fuzzReadiness",
  },
  adversarial: {
    run: "adversarialRun",
    replay: "adversarialReplay",
  },
  recipe: {
    validate: "recipeValidate",
    build: "recipeBuild",
  },
  "workspace-policy": {
    check: "workspacePolicyCheck",
  },
  video: {
    render: "videoRender",
    compose: "videoCompose",
  },
  "browser-session": {
    describe: "browserSessionDescribe",
    open: "browserSessionOpen",
    take: "browserSessionTake",
    steps: "browserSessionSteps",
    act: "browserSessionAct",
    observe: "browserSessionObserve",
    status: "browserSessionStatus",
    network: "browserSessionNetwork",
    close: "browserSessionClose",
    serve: "browserSessionServe",
  },
  "preview-lease": {
    status: "previewLeaseStatus",
    release: "previewLeaseRelease",
  },
  artifacts: {
    verify: "artifactsVerify",
    "apply-preflight": "artifactsApplyPreflight",
    "browser-metrics": "artifactsBrowserMetrics",
    diagnostics: "artifactsDiagnostics",
    "transfer-verify": "artifactsTransferVerify",
    "transfer-probes": "artifactsTransferProbes",
    "export-links": "artifactsExportLinks",
    benchmark: "artifactsBenchmark",
    "discover-partial": "artifactsDiscoverPartial",
    "bench-results": "artifactsBenchResults",
    "bench-compare": "artifactsBenchCompare",
  },
  bench: {
    summarize: "benchSummarize",
    matrix: "benchMatrix",
    compare: "benchCompare",
  },
  runs: {
    status: "runsStatus",
    artifacts: "runsArtifacts",
    cancel: "runsCancel",
  },
  target: {
    provision: "targetProvision",
  },
  mcp: {
    "render-client-configs": "mcpRenderClientConfigs",
  },
  runtime: {
    descriptor: "runtimeDescriptor",
  },
  commands: "commands",
  doctor: "doctor",
  cleanup: "cleanup",
  schema: {
    recipe: "recipeSchema",
  },
  run: "run",
} as const

type CliCommandRoutes = typeof cliCommandRoutes
type CliRoute = CliCommandRoutes[keyof CliCommandRoutes]
type RouteHandlerName<Route> = Route extends string ? Route : Route extends Record<string, infer HandlerName extends string> ? HandlerName : never
type CliCommandHandlerName = RouteHandlerName<CliRoute>

export type CliCommandRouter = {
  printHelp(): void | Promise<void>
} & Record<CliCommandHandlerName, CliCommandHandler>

// Loaded on demand so routing (and `version`) does not import output.ts.
async function writeJsonFailure(command: string, message: string, details: Record<string, unknown>): Promise<void> {
  const output = await import("./output.js")
  output.writeJsonFailure(command, message, details)
}

function isCommandHandlerName(route: CliRoute): route is Extract<CliRoute, string> {
  return typeof route === "string"
}

function routeForCommand(command: string): CliRoute | undefined {
  return Object.prototype.hasOwnProperty.call(cliCommandRoutes, command) ? cliCommandRoutes[command as keyof CliCommandRoutes] : undefined
}

export async function routeCliCommand(argv: string[], router: CliCommandRouter): Promise<number> {
  const args = [...argv]
  const command = args.shift()

  const jspiRespawnExitCode = await maybeRespawnWithJspi(command, args)
  if (jspiRespawnExitCode !== undefined) {
    return jspiRespawnExitCode
  }

  if (!command || command === "help" || command === "--help" || command === "-h") {
    await router.printHelp()
    return command ? 0 : 1
  }

  if (command === "--version" || command === "-v" || command === "version") {
    console.log(CLI_VERSION)
    return 0
  }

  const route = routeForCommand(command)
  if (!route) {
    if (wantsJsonOutput(argv)) {
      await writeJsonFailure(command, `Unknown command: ${command}`, { code: "unknown-command" })
      return 1
    }
    console.error(`Unknown command: ${command}`)
    await router.printHelp()
    return 1
  }

  if (isCommandHandlerName(route)) {
    return router[route](args)
  }

  const subcommand = args.shift()
  const handlerName = subcommand ? (route as Partial<Record<string, CliCommandHandlerName>>)[subcommand] : undefined
  if (!handlerName) {
    if (wantsJsonOutput(argv)) {
      await writeJsonFailure(command, `Unknown ${command} command: ${subcommand ?? ""}`, { code: "unknown-subcommand", subcommand: subcommand ?? null })
      return 1
    }
    console.error(`Unknown ${command} command: ${subcommand ?? ""}`)
    await router.printHelp()
    return 1
  }

  return router[handlerName](args)
}

async function maybeRespawnWithJspi(command: string | undefined, args: string[]): Promise<number | undefined> {
  if (!command || !["boot", "run", "recipe-run", "adversarial", "agent-task-run", "run-agent-task", "run-wordpress-workload"].includes(command)) {
    return undefined
  }

  if (!shouldRespawnWithJspi()) {
    return undefined
  }

  const requiredFlags = ["--experimental-wasm-jspi", "--experimental-wasm-stack-switching"]
  const missingFlags = requiredFlags.filter((flag) => !process.execArgv.includes(flag))
  const child = spawn(process.execPath, [...missingFlags, ...process.execArgv, ...process.argv.slice(1, 2), command, ...args], {
    stdio: "inherit",
    env: {
      ...process.env,
      WP_CODEBOX_JSPI_RESPAWNED: "1",
    },
  })

  let parentSignal: NodeJS.Signals | undefined
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"]
  const forwardSignal = (signal: NodeJS.Signals): void => {
    parentSignal ??= signal
    child.kill(signal)
  }
  for (const signal of signals) {
    process.on(signal, forwardSignal)
  }

  try {
    const exit = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
      child.once("error", reject)
      child.once("close", (status, signal) => resolveExit({ status, signal }))
    })

    const signal = exit.signal ?? parentSignal
    if (signal) {
      for (const forwardedSignal of signals) {
        process.off(forwardedSignal, forwardSignal)
      }
      process.kill(process.pid, signal)
      return 1
    }

    return exit.status ?? 1
  } catch {
    return undefined
  } finally {
    for (const signal of signals) {
      process.off(signal, forwardSignal)
    }
  }
}

function shouldRespawnWithJspi(): boolean {
  if (process.env.WP_CODEBOX_JSPI_RESPAWNED || process.env.WP_CODEBOX_NO_JSPI_RESPAWN || process.env.PLAYGROUND_NO_JSPI_RESPAWN) {
    return false
  }

  if ("Suspending" in WebAssembly) {
    return false
  }

  if (process.versions.bun || "Deno" in globalThis) {
    return false
  }

  if (Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10) < 23) {
    return false
  }

  return !["--experimental-wasm-jspi", "--experimental-wasm-stack-switching"].every((flag) => process.execArgv.includes(flag))
}
