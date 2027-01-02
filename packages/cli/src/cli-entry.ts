import { routeCliCommand, type CliCommandRouter } from "./command-router.js"

type CliCommandHandler = (args: string[]) => Promise<number>

// Command modules are imported only after routing selects them, so cheap paths
// such as `version`, `help` and `browser-session status` do not pay for loading
// every command (and its runtime-core, ajv and Playground dependencies).
function lazy<Name extends string>(load: () => Promise<Record<Name, CliCommandHandler>>, name: Name): CliCommandHandler {
  return async (args) => (await load())[name](args)
}

const cliCommandHandlers: Omit<CliCommandRouter, "printHelp"> = {
  boot: lazy(() => import("./commands/runtime.js"), "runBootCommand"),
  validateBlueprint: lazy(() => import("./commands/runtime.js"), "runValidateBlueprintCommand"),
  materializeReplayPackage: lazy(() => import("./commands/replay-package.js"), "runMaterializeReplayPackageCommand"),
  recipeRun: lazy(() => import("./commands/recipe-run.js"), "runRecipeRunCommand"),
  agentTaskRun: lazy(() => import("./commands/agent-task-run.js"), "runAgentTaskRunCommand"),
  runFuzzSuite: lazy(() => import("./commands/wordpress-runtime.js"), "runFuzzSuiteCommand"),
  fuzzMinimizeCase: lazy(() => import("./commands/wordpress-runtime.js"), "runFuzzMinimizeCaseCommand"),
  runWordPressWorkload: lazy(() => import("./commands/wordpress-runtime.js"), "runWordPressWorkloadCommand"),
  wordpressSource: lazy(() => import("./commands/wordpress-source.js"), "runWordPressSourceCommand"),
  fuzzDescriptor: lazy(() => import("./commands/wordpress-runtime.js"), "runFuzzDescriptorCommand"),
  fuzzReadiness: lazy(() => import("./commands/wordpress-runtime.js"), "runFuzzReadinessCommand"),
  adversarialRun: lazy(() => import("./commands/adversarial.js"), "runAdversarialRecipeCommand"),
  adversarialReplay: lazy(() => import("./commands/adversarial.js"), "runAdversarialReplayCommand"),
  recipeValidate: lazy(() => import("./commands/recipe-run.js"), "runRecipeValidateCommand"),
  recipeBuild: lazy(() => import("./commands/recipe-build.js"), "runRecipeBuildCommand"),
  workspacePolicyCheck: lazy(() => import("./commands/workspace-policy.js"), "runWorkspacePolicyCheckCommand"),
  artifactsVerify: lazy(() => import("./commands/artifacts.js"), "runArtifactsVerifyCommand"),
  artifactsApplyPreflight: lazy(() => import("./commands/artifacts.js"), "runArtifactsApplyPreflightCommand"),
  artifactsBrowserMetrics: lazy(() => import("./commands/artifacts.js"), "runArtifactsBrowserMetricsCommand"),
  artifactsDiagnostics: lazy(() => import("./commands/artifacts.js"), "runArtifactsDiagnosticsCommand"),
  artifactsTransferVerify: lazy(() => import("./commands/artifacts.js"), "runArtifactsTransferVerifyCommand"),
  artifactsTransferProbes: lazy(() => import("./commands/artifacts.js"), "runArtifactsTransferProbesCommand"),
  artifactsExportLinks: lazy(() => import("./commands/artifacts.js"), "runArtifactsExportLinksCommand"),
  artifactsBenchmark: lazy(() => import("./commands/artifacts.js"), "runArtifactsBenchmarkCommand"),
  artifactsDiscoverPartial: lazy(() => import("./commands/artifacts.js"), "runArtifactsDiscoverPartialCommand"),
  artifactsBenchResults: lazy(() => import("./commands/benchmark.js"), "runArtifactsBenchResultsCommand"),
  benchMatrix: lazy(() => import("./commands/benchmark.js"), "runBenchMatrixCommand"),
  artifactsBenchCompare: lazy(() => import("./commands/benchmark.js"), "runArtifactsBenchCompareCommand"),
  benchSummarize: lazy(() => import("./commands/benchmark.js"), "runBenchSummarizeCommand"),
  benchCompare: lazy(() => import("./commands/benchmark.js"), "runBenchCompareCommand"),
  runsStatus: lazy(() => import("./commands/runs.js"), "runRunsStatusCommand"),
  runsArtifacts: lazy(() => import("./commands/runs.js"), "runRunsArtifactsCommand"),
  runsCancel: lazy(() => import("./commands/runs.js"), "runRunsCancelCommand"),
  videoRender: lazy(() => import("./commands/video.js"), "runVideoRenderCommand"),
  videoCompose: lazy(() => import("./commands/video.js"), "runVideoComposeCommand"),
  browserSessionOpen: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionOpenCommand"),
  browserSessionTake: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionTakeCommand"),
  browserSessionSteps: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionStepsCommand"),
  browserSessionAct: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionActCommand"),
  browserSessionObserve: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionObserveCommand"),
  browserSessionStatus: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionStatusCommand"),
  browserSessionDescribe: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionDescribeCommand"),
  browserSessionNetwork: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionNetworkCommand"),
  browserSessionClose: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionCloseCommand"),
  browserSessionServe: lazy(() => import("./commands/browser-session.js"), "runBrowserSessionServeCommand"),
  previewLeaseStatus: lazy(() => import("./commands/preview-lease.js"), "runPreviewLeaseStatusCommand"),
  previewLeaseRelease: lazy(() => import("./commands/preview-lease.js"), "runPreviewLeaseReleaseCommand"),
  targetProvision: lazy(() => import("./commands/target.js"), "runTargetProvisionCommand"),
  mcpRenderClientConfigs: lazy(() => import("./commands/mcp.js"), "runMcpRenderClientConfigsCommand"),
  runtimeDescriptor: lazy(() => import("./commands/discovery.js"), "runRuntimeDescriptorCommand"),
  commands: lazy(() => import("./commands/discovery.js"), "runCommandsCommand"),
  recipeSchema: lazy(() => import("./commands/discovery.js"), "runRecipeSchemaCommand"),
  doctor: lazy(() => import("./commands/doctor.js"), "runDoctorCommand"),
  cleanup: lazy(() => import("./commands/doctor.js"), "runCleanupCommand"),
  run: lazy(() => import("./commands/runtime.js"), "runRunCommand"),
}

async function printHelp(): Promise<void> {
  const help = await import("./help.js")
  help.printHelp()
}

export async function runCli(args: string[]): Promise<number> {
  return routeCliCommand(args, { printHelp, ...cliCommandHandlers })
}
