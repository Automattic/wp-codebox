import { access, copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import { homedir } from "node:os"
import { spawn } from "node:child_process"
import { delimiter, join } from "node:path"
import { BROWSER_ACTION_CORPUS_SCHEMA, BROWSER_ADAPTIVE_EXPLORATION_SCHEMA, BROWSER_MULTI_ACTOR_SCENARIO_SCHEMA, BROWSER_PROBE_PROFILES, BROWSER_TOOL_VERIFIER_RESULT_SCHEMA, HostToolRegistry, assertRuntimeCommandAllowed, browserActionCorpusArtifact, browserActionCorpusContract, browserAdaptiveExplorationContract, browserEnvironment, browserEnvironmentDigest, browserGeolocation, browserInteractionScriptUsesEvaluate, browserToolVerifierInputSummary, createHostToolRegistry, executeHostTool, resolveCommandPath, transportFaultModel, validateBrowserInteractionScript, type BrowserActionCorpusArtifact, type BrowserActionCorpusContract, type BrowserAdaptiveExplorationArtifact, type BrowserAdaptiveExplorationContract, type BrowserEnvironment, type BrowserGeolocationPermissionState, type BrowserInteractionStep, type BrowserMultiActorScenario, type BrowserToolVerifierResult, type ExecutionSpec, type HostToolDefinition, type JsonValue, type RuntimeCreateSpec, type TransportFaultModel } from "@automattic/wp-codebox-core"
import { now, sha256 } from "@automattic/wp-codebox-core/internals"
import { browserInteractionStepsFromArgs, browserStepTimeoutMs, durationStringMs, sanitizeScreenshotName } from "./browser-actions.js"
import { BrowserArtifactSession } from "./browser-artifact-session.js"
import { BrowserCommandArtifactError, isBrowserCommandArtifactError } from "./browser-command-artifact-error.js"
import { runBrowserMultiActorScenarioCommand } from "./browser-multi-actor-scenario-runner.js"
import type { BrowserArtifact, BrowserProbeAuthSummary, BrowserProbeErrorRecord, BrowserProbeNetworkRecord, BrowserProbeViewport, BrowserProbeWebSocketRecord, BrowserStepRecord } from "./browser-artifacts.js"
import { attachBrowserCaptureListeners, captureBrowserPageHtml, launchChromiumBrowser, settleBrowserNetworkTasks, trackBrowserNavigation, type BrowserNavigationTracker } from "./browser-capture-session.js"
import { captureBrowserDomSnapshot, type BrowserDomSnapshotArtifact } from "./browser-dom-snapshot.js"
import { browserAssertionsSummary, browserStepRecord, executeBrowserInteractionStep } from "./browser-interactions.js"
import { browserCommandLivenessPolicy, isBrowserCommandLivenessError, withBrowserCommandLiveness } from "./browser-liveness.js"
import { serializeBrowserError } from "./browser-metrics.js"
import { BROWSER_CPU_PROFILE_CAPTURE, BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US, browserCpuProfileIntervalArg, startBrowserCpuProfiler, writeBrowserCpuProfileArtifacts, type BrowserCpuProfile, type BrowserCpuProfiler, type BrowserCpuProfileSummary } from "./browser-cpu-profile.js"
import { executeBrowserObservationAssertion } from "./browser-observation-assertions.js"
import { browserPreviewCleanupErrorIsFatal, browserPreviewNetworkPolicyIsActive, browserPreviewNetworkPolicySummary, browserPreviewNeedsContextRouting, browserPreviewReadinessError, browserPreviewTopology, browserPreviewTransportFaultPolicy, closeBrowserAndDrainPreviewRoutes, createBrowserPreviewRouteTracker, resolveBrowserPreviewUrl, routeBrowserPreviewContextNetwork } from "./browser-preview-routing.js"
import { browserCommandResult } from "./browser-result-sanitization.js"
import { BROWSER_PROBE_STATE_INIT_SCRIPT, browserProbeReplayability, browserProbeViewport } from "./browser-probe.js"
import { runBrowserProbeCommand, type BrowserProbeRunPlan } from "./browser-probe-runner.js"
import { browserActionTargetUrls, browserAuthRequest, browserProbeWaterfallArtifact, browserProbeWebSocketArtifact, browserProbeWebSocketSummary, browserRedirectDiagnosticsArtifact, browserRequestCoverageArtifact, browserStorageStateAuthSummary, browserStorageStateImportFromArgs, browserWordPressDiagnosticsArtifact, createBrowserProbeProgressTracker, fileSha256, installBrowserWordPressDiagnostics, installWordPressAdminAuthCookies, installWordPressLoginSession, browserWordPressLoginRequest, livenessRemainingWallTimeMs, normalizeBrowserProbeScriptCheckpoint, type BrowserCommandProgressEvent, type BrowserStorageStateImport, type BrowserWordPressLoginRequest } from "./browser-probe-support.js"
import { positiveIntegerArg } from "./command-args.js"
import { browserRequestRulesFromArgs, browserRequestRulesSummary, BrowserRequestRulesEngine, installBrowserRequestRules, type BrowserRequestRules } from "./browser-request-rules.js"
import { argValue, commaListArg, durationArg, strictBooleanArg, viewportArg } from "./commands.js"
import type { PlaygroundRunResponse } from "./playground-command-errors.js"
import type { PlaygroundCliServer } from "./preview-server.js"
import { assertBrowserSiteTargetAuth, assertBrowserSiteTargetMutationAllowed, browserSiteTargetEvidence, browserSiteTargetTopology, resolveBrowserSiteTarget, type BrowserSiteTarget } from "./browser-site-target.js"
import type { Page } from "playwright"
import { discoverBrowserActionCorpusDescriptors } from "./browser-action-discovery.js"
import { exploreAdaptiveBrowserStateMachine } from "./browser-adaptive-explorer.js"
import { createBrowserAccessibilityCollector } from "./browser-accessibility-collector.js"
import { browserEnvironmentCell, createPlaywrightBrowserEnvironmentContext, observePlaywrightBrowserEnvironment, resolvePlaywrightBrowserEnvironment, type PlaywrightBrowserEnvironmentSession } from "./browser-environment-matrix.js"
import { installBrowserTransportFaults, type BrowserTransportFaultReport, type InstalledBrowserTransportFaults } from "./browser-transport-faults.js"
import { browserPresentationInitScript, validateBrowserPresentation, type BrowserPresentation } from "./browser-presentation.js"
import { setBrowserAnnotationTheme, type BrowserAnnotationTheme } from "./browser-annotations.js"

export { discoverBrowserActionCorpusDescriptors } from "./browser-action-discovery.js"

const BROWSER_STEP_DEFAULT_TIMEOUT_MS = 15_000
const BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS = 120_000

interface HostToolLookup {
  get(name: string): ReturnType<HostToolRegistry["get"]>
}

export interface BrowserActionsRunPlan {
  initialUrl?: string
  steps: BrowserInteractionStep[]
  capture: Set<string>
  stepTimeoutMs: number
  totalTimeoutMs: number
  networkSettleTimeoutMs: number
  requestedViewport?: { width: number; height: number }
  videoSize?: { width: number; height: number }
  videoQuality?: "default" | "high"
  requestedEnvironment?: BrowserEnvironment
  authRequest?: { userId: number }
  loginRequest?: BrowserWordPressLoginRequest
  storageStateImport?: BrowserStorageStateImport
  maxDomSnapshotElements: number
  actionCorpus?: BrowserActionCorpusContract
  adaptiveExploration?: BrowserAdaptiveExplorationContract
  transportFaults?: TransportFaultModel
  reusePage?: boolean
  presentation?: BrowserPresentation
  annotationTheme?: BrowserAnnotationTheme
  /** Sampling interval in microseconds used when capture includes cpu-profile. */
  cpuProfileIntervalUs?: number
  /** wp-codebox/browser-request-rules/v1 rules that narrow allow-mutation per request. */
  requestRules?: BrowserRequestRules
}

interface BrowserRunPlan {
  profile: string
  capture: string[]
  probe?: BrowserProbeRunPlan
  actions?: BrowserActionsRunPlan
}

export async function runBrowserActionsCommand({
  abortSignal,
  artifactRoot,
  plan,
  runtimeSpec,
  runPlaygroundCommand,
  server,
  target,
  spec,
  onProgress,
  session,
}: {
  abortSignal?: AbortSignal
  artifactRoot: string
  plan?: BrowserActionsRunPlan
  runtimeSpec: RuntimeCreateSpec
  runPlaygroundCommand?: (command: string, server: PlaygroundCliServer, options: { code: string } | { scriptPath: string }) => Promise<PlaygroundRunResponse>
  server?: PlaygroundCliServer
  /** Site the browser drives. Defaults to the Playground target derived from server. */
  target?: BrowserSiteTarget
  spec: ExecutionSpec
  onProgress?: (event: BrowserCommandProgressEvent) => void
  session?: PlaywrightBrowserEnvironmentSession
}): Promise<{ artifact: BrowserArtifact; output: string }> {
  const args = spec.args ?? []
  const runPlan = plan ?? await browserActionsRunPlanFromArgs(args, artifactRoot)
  const steps = [...runPlan.steps]
  if (runPlan.adaptiveExploration && (runPlan.initialUrl || runPlan.actionCorpus || steps.length > 0)) {
    throw new Error("wordpress.browser-actions adaptive-exploration-json is a standalone additive mode and cannot be combined with url, steps-json, or action-corpus-json")
  }
  const initialUrl = runPlan.initialUrl ?? runPlan.adaptiveExploration?.startUrl
  if (steps.length === 0 && !initialUrl) {
    throw new Error("wordpress.browser-actions requires steps-json=<array>, url=<path-or-url>, or adaptive-exploration-json=<object>")
  }

  if (initialUrl && !runPlan.reusePage && steps[0]?.kind !== "navigate") {
    steps.unshift({ kind: "navigate", url: initialUrl })
  }

  // evaluate (arbitrary page JS) is gated by a dedicated policy capability,
  // mirroring how wordpress.run-php is gated. Non-JS interaction steps are
  // allowed whenever wordpress.browser-actions itself is allowed.
  if (browserInteractionScriptUsesEvaluate(steps)) {
    assertRuntimeCommandAllowed("wordpress.browser-actions.evaluate", runtimeSpec.policy)
  }
  const capture = runPlan.capture

  for (const item of capture) {
    if (!["steps", "console", "errors", "html", "network", "websocket", "cpu-profile", "screenshot", "dom-snapshot", "video"].includes(item)) {
      throw new Error(`wordpress.browser-actions capture supports steps, console, errors, html, network, websocket, cpu-profile, screenshot, dom-snapshot, video: ${item}`)
    }
  }

  const stepTimeoutMs = runPlan.stepTimeoutMs
  const totalTimeoutMs = runPlan.totalTimeoutMs
  const livenessPolicy = browserCommandLivenessPolicy({ wallTimeoutMs: totalTimeoutMs, networkSettleTimeoutMs: runPlan.networkSettleTimeoutMs })
  const requestedViewport = runPlan.requestedViewport
  const requestedEnvironment = browserEnvironment({ ...(requestedViewport ? { viewport: requestedViewport } : {}), ...(runPlan.requestedEnvironment ?? {}) })
  const authRequest = runPlan.authRequest
  const storageStateImport = runPlan.storageStateImport
  if (authRequest && storageStateImport) {
    throw new Error("wordpress.browser-actions supports one browser authentication source at a time: use auth=wordpress-admin or storage-state, not both")
  }
  const loginRequest = runPlan.loginRequest
  if (loginRequest && (authRequest || storageStateImport)) {
    throw new Error("wordpress.browser-actions supports one browser authentication source at a time: use auth=wordpress-login or storage-state, not both")
  }
  const siteTarget = resolveBrowserSiteTarget("wordpress.browser-actions", target, server, runPlaygroundCommand)
  assertBrowserSiteTargetMutationAllowed("wordpress.browser-actions", siteTarget, args)
  assertBrowserSiteTargetAuth("wordpress.browser-actions", siteTarget, authRequest ? "wordpress-admin" : loginRequest ? "wordpress-login" : storageStateImport ? "storage-state" : undefined)
  const sitePhp = siteTarget.php
  const siteTargetEvidence = browserSiteTargetEvidence(siteTarget)
  const maxDomSnapshotElements = runPlan.maxDomSnapshotElements
  const artifactSession = new BrowserArtifactSession(artifactRoot, "files/browser", { source: "wordpress.browser-actions", operation: "browser-actions" })

  const stepRecords: BrowserStepRecord[] = []
  const consoleMessages: Record<string, unknown>[] = []
  const errors: BrowserProbeErrorRecord[] = []
  const network: BrowserProbeNetworkRecord[] = []
  const webSockets: BrowserProbeWebSocketRecord[] = []
  const networkTasks: Array<Promise<void>> = []
  const screenshotPath = artifactSession.absolutePath("screenshot.png")
  const startedAt = now()
  const startedAtMs = Date.now()
  const progress = createBrowserProbeProgressTracker(startedAt, 0)
  // High-fidelity capture streams compositor frames over CDP. Chromium only
  // composites at device pixels for the screencast when the scale is forced
  // at launch; the context's deviceScaleFactor alone yields CSS-pixel frames.
  const highVideoScale = runPlan.videoQuality === "high" && capture.has("video") ? (requestedEnvironment.deviceScaleFactor ?? 1) : 1
  const browser = session?.browser ?? await launchChromiumBrowser(highVideoScale !== 1 ? { args: [`--force-device-scale-factor=${highVideoScale}`] } : {})
  const topology = browserSiteTargetTopology(siteTarget, args, runtimeSpec)
  const { preview, networkPolicy } = topology
  const routeTracker = session?.routeTracker ?? createBrowserPreviewRouteTracker()
  let requestedUrl = initialUrl ? topology.resolveUrl(initialUrl) : preview.effectiveOrigin
  let finalUrl = requestedUrl
  let htmlSha256: string | undefined
  let screenshotSha256: string | undefined
  const videoStagingDirectory = artifactSession.absolutePath("video-source")
  let videoRecording: import("playwright").Video | null = null
  let videoCaptureTask: Promise<void> | undefined
  let stopVideoCapture = false
  let videoFrameCount = 0
  let videoFrameError: Error | undefined
  const videoFrameTimes: number[] = []
  const highVideo = runPlan.videoQuality === "high"
  let videoSaved = false
  let videoCaptureFailed = false
  let videoStartedAt: number | undefined
  let videoStartedWallAt: number | undefined
  let videoRecordingOrigin: number | undefined
  let videoFinishedAt: number | undefined
  let videoDimensions: { width: number; height: number } | undefined
  const screenshots: string[] = []
  const domSnapshots: Array<{ screenshot: string; snapshot: string; step?: { index: number; name?: string; kind: string }; elementCount: number; capturedElements: number; truncated: boolean }> = []
  const verifierResults: NonNullable<BrowserArtifact["summary"]["verifierResults"]> = []
  let viewport: BrowserProbeViewport | null = null
  let authSummary: BrowserProbeAuthSummary | undefined
  let pendingError: Error | undefined
  let artifact: BrowserArtifact | undefined
  let wordpressDiagnosticsReady = false
  let actionCorpusArtifact: BrowserActionCorpusArtifact | undefined
  let actionCorpusSummary: BrowserArtifact["summary"]["actionCorpus"] | undefined
  let adaptiveExplorationArtifact: BrowserAdaptiveExplorationArtifact | undefined
  let adaptiveExplorationSummary: BrowserArtifact["summary"]["adaptiveExploration"] | undefined
  let environmentRuntime: Awaited<ReturnType<typeof createPlaywrightBrowserEnvironmentContext>> | undefined
  let environmentEvidence: BrowserArtifact["summary"]["environment"] | undefined
  let resolvedEnvironment: Awaited<ReturnType<typeof resolvePlaywrightBrowserEnvironment>> | undefined
  let activePage: Page | undefined
  let navigationTracker: BrowserNavigationTracker | undefined
  let adaptiveCaptureNavigationUnsettled = false
  let adaptiveCaptureBudgetMs = 0
  let installedTransportFaults: InstalledBrowserTransportFaults | undefined
  let transportFaultReport: BrowserTransportFaultReport | undefined
  let cpuProfiler: BrowserCpuProfiler | undefined
  let requestRulesEngine: BrowserRequestRulesEngine | undefined
  let removeRequestRules: (() => Promise<void>) | undefined
  let cpuProfile: { profile: BrowserCpuProfile; summary: BrowserCpuProfileSummary } | undefined
  const stopCpuProfile = async () => {
    if (cpuProfiler) cpuProfile = await cpuProfiler.stop(stepRecords.map((record) => ({ name: `step-${record.index}:${record.kind}`, timestamp: record.finishedAt })))
  }
  const abortHandler = () => {
    pendingError ??= new Error("Browser command aborted during runtime cleanup")
    void activePage?.close().catch(() => undefined)
    void environmentRuntime?.close().catch(() => undefined)
    if (!session) void browser.close().catch(() => undefined)
  }
  abortSignal?.addEventListener("abort", abortHandler, { once: true })

  try {
    if (abortSignal?.aborted) {
      abortHandler()
      throw pendingError
    }
    const previewReadinessError = browserPreviewReadinessError(preview)
    if (previewReadinessError) {
      throw previewReadinessError
    }
    resolvedEnvironment = session?.resolved ?? await resolvePlaywrightBrowserEnvironment(browserEnvironmentCell(requestedEnvironment), browser)
    const unsupportedEnvironment = resolvedEnvironment.capabilities.filter(({ fidelity }) => fidelity === "unsupported").map(({ id }) => id)
    environmentEvidence = {
      requested: requestedEnvironment,
      resolved: resolvedEnvironment.effective,
      provider: resolvedEnvironment.provider,
      capabilities: resolvedEnvironment.capabilities,
      unsupported: unsupportedEnvironment,
      inconclusive: [...resolvedEnvironment.capabilities.filter(({ fidelity }) => fidelity === "emulated").map(({ id }) => id), "browser.environment.observation"],
    }
    if (unsupportedEnvironment.length > 0) {
      throw new Error(`wordpress.browser-actions browser environment is unsupported: ${unsupportedEnvironment.join(", ")}`)
    }
    // A recording is a context-level capability, so asking for video requires the
    // environment context path rather than a bare page.
    const needsEnvironmentContext = Object.keys(requestedEnvironment).length > 0 || browserPreviewNeedsContextRouting(networkPolicy) || !!storageStateImport || !!runPlan.transportFaults || capture.has("video") || !!runPlan.presentation || !!runPlan.requestRules
    if (capture.has("video")) {
      videoRecordingOrigin = performance.now()
      videoStartedWallAt = Date.now()
    }
    setBrowserAnnotationTheme(runPlan.annotationTheme ?? {})
    environmentRuntime = session?.runtime ?? (needsEnvironmentContext ? await createPlaywrightBrowserEnvironmentContext(browser, resolvedEnvironment, {
      contextOptions: {
        ...topology.contextOptions(),
        ...(storageStateImport ? { storageState: storageStateImport.storageState } : {}),
        ...(runPlan.transportFaults ? { serviceWorkers: "block" as const } : {}),
        ...(capture.has("video") && !highVideo ? { recordVideo: { dir: videoStagingDirectory, ...(browserVideoSize(runPlan.videoSize, requestedEnvironment.viewport) ? { size: browserVideoSize(runPlan.videoSize, requestedEnvironment.viewport) } : {}) } } : {}),
      },
    }) : undefined)
    const context = environmentRuntime?.context ?? null
    if (context && !session) {
      await routeBrowserPreviewContextNetwork(context, networkPolicy, topology.origins.localProxyOrigin, routeTracker)
    }
    if (context && runPlan.transportFaults) installedTransportFaults = await installBrowserTransportFaults(context, runPlan.transportFaults, { policy: browserPreviewTransportFaultPolicy(networkPolicy, topology.origins.localProxyOrigin), serviceWorkersBlocked: true })
    if (runPlan.requestRules) {
      if (!context) throw new Error("wordpress.browser-actions request-rules requires a browser context")
      // Installed last so the rules run before transport faults and preview routing.
      requestRulesEngine = new BrowserRequestRulesEngine(runPlan.requestRules, strictBooleanArg(args, "allow-mutation", false))
      removeRequestRules = await installBrowserRequestRules(context, requestRulesEngine)
    }
    const page = activePage = environmentRuntime?.page ?? await browser.newPage()
    if (capture.has("video")) {
      if (highVideo) {
        const viewport = requestedEnvironment.viewport ?? { width: 1280, height: 720 }
        const scale = requestedEnvironment.deviceScaleFactor ?? 1
        videoDimensions = { width: Math.round(viewport.width * scale), height: Math.round(viewport.height * scale) }
        const frameDirectory = join(videoStagingDirectory, "frames")
        await mkdir(frameDirectory, { recursive: true })
        // Stream compositor frames over CDP: Chromium emits a frame on every
        // repaint (~60fps during motion, none while idle), so cursor glides and
        // smooth scrolls stay continuous. Each frame keeps its paint timestamp
        // and is encoded with its real duration.
        const cdp = await page.context().newCDPSession(page)
        const frameWrites: Array<Promise<void>> = []
        cdp.on("Page.screencastFrame", (frame: { data: string; sessionId: number; metadata: { timestamp?: number } }) => {
          const index = ++videoFrameCount
          const paintedAtMs = typeof frame.metadata.timestamp === "number" ? frame.metadata.timestamp * 1000 : Date.now()
          videoFrameTimes.push(paintedAtMs)
          frameWrites.push(writeFile(join(frameDirectory, `frame-${String(index).padStart(6, "0")}.jpg`), Buffer.from(frame.data, "base64")).catch((error) => { videoFrameError ??= error instanceof Error ? error : new Error(String(error)) }))
          void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined)
        })
        await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: videoDimensions.width, maxHeight: videoDimensions.height, everyNthFrame: 1 })
        videoCaptureTask = (async () => {
          while (!stopVideoCapture) await new Promise((resolve) => setTimeout(resolve, 50))
          await cdp.send("Page.stopScreencast").catch(() => undefined)
          await Promise.all(frameWrites)
          await cdp.detach().catch(() => undefined)
        })()
      } else {
        videoRecording = page.video()
        videoDimensions = browserVideoSize(runPlan.videoSize, requestedEnvironment.viewport) ?? requestedEnvironment.viewport ?? { width: 1280, height: 720 }
      }
      videoStartedAt = videoRecordingOrigin
    }
    navigationTracker = trackBrowserNavigation(page)
    if (onProgress) {
      await page.exposeFunction("__wpCodeboxProbeCheckpointEvent", (checkpoint: unknown) => {
        const normalized = normalizeBrowserProbeScriptCheckpoint(checkpoint)
        if (!normalized) {
          return
        }
        progress.mark("checkpoint", normalized.timestamp, normalized)
        onProgress({ command: "wordpress.browser-actions", phase: "checkpoint", checkpoint: normalized, progress: progress.summary() })
      })
    }
    await page.addInitScript(BROWSER_PROBE_STATE_INIT_SCRIPT)
    if (runPlan.presentation) await page.addInitScript(browserPresentationInitScript(runPlan.presentation))
    if (storageStateImport) {
      authSummary = browserStorageStateAuthSummary(storageStateImport.summary)
    }
    if (authRequest && sitePhp) {
      authSummary = await installWordPressAdminAuthCookies({ command: "wordpress.browser-actions", cookieUrls: topology.authCookieUrls(browserActionTargetUrls(steps, preview.effectiveOrigin, requestedUrl)), page, runPlaygroundCommand: sitePhp.runPlaygroundCommand, runtimeSpec, server: sitePhp.server, userId: authRequest.userId })
    }
    if (loginRequest) {
      authSummary = await installWordPressLoginSession({ command: "wordpress.browser-actions", environment: spec.environment, page, request: loginRequest, siteUrl: preview.effectiveOrigin })
    }
    // The diagnostics mu-plugin is written into the site, so it is only installed where Codebox owns PHP.
    wordpressDiagnosticsReady = sitePhp ? await installBrowserWordPressDiagnostics(sitePhp.runPlaygroundCommand, sitePhp.server) : false
    viewport = await browserProbeViewport(page)
    attachBrowserCaptureListeners({
      captureConsole: capture.has("console") || Boolean(runPlan.adaptiveExploration),
      captureErrors: capture.has("errors") || Boolean(runPlan.adaptiveExploration),
      captureNetwork: true,
      captureWebSocket: capture.has("websocket"),
      consoleMessages,
      errors,
      network,
      networkTasks,
      page,
      webSockets,
    })
    if (capture.has(BROWSER_CPU_PROFILE_CAPTURE)) {
      cpuProfiler = await startBrowserCpuProfiler(page, runPlan.cpuProfileIntervalUs ?? BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US)
    }

    if (runPlan.actionCorpus || runPlan.adaptiveExploration) {
      const generatedStartUrl = runPlan.actionCorpus?.startUrl ?? runPlan.adaptiveExploration?.startUrl
      if (!steps.some((step) => step.kind === "navigate") && generatedStartUrl) {
        steps.unshift({ kind: "navigate", url: generatedStartUrl, waitFor: "domcontentloaded" })
      }
      if (steps[0]?.kind === "navigate") {
        const navigateStep = steps.shift()!
        const navigateStartedAt = now()
        const navigateStartedAtMs = Date.now()
        try {
          await executeBrowserInteractionStep(page, navigateStep, preview.effectiveOrigin, stepTimeoutMs, async (fileName, write) => {
            await artifactSession.writeGenerated("screenshot", fileName, write)
            return { path: artifactSession.path(fileName), isDefault: fileName === "screenshot.png" }
          }, capture.has("video"), runPlan.presentation)
          finalUrl = page.url()
          requestedUrl = resolveBrowserPreviewUrl((navigateStep.url ?? "").trim(), preview.effectiveOrigin)
          stepRecords.push({ ...browserStepRecord(0, navigateStep, "ok", navigateStartedAt, navigateStartedAtMs, finalUrl, {}), ...(videoStartedAt !== undefined ? { videoOffsetMs: { startMs: Math.max(0, Math.round(navigateStartedAtMs - videoStartedWallAt!)), endMs: Math.max(0, Math.round(performance.now() - videoStartedAt)) } } : {}) })
        } catch (error) {
          const serialized = serializeBrowserError("probe-error", error)
          errors.push(serialized)
          stepRecords.push({ ...browserStepRecord(0, navigateStep, "failed", navigateStartedAt, navigateStartedAtMs, page.url(), { error: serialized }), ...(videoStartedAt !== undefined ? { videoOffsetMs: { startMs: Math.max(0, Math.round(navigateStartedAtMs - videoStartedWallAt!)), endMs: Math.max(0, Math.round(performance.now() - videoStartedAt)) } } : {}) })
          throw error
        }
      }
      if (runPlan.actionCorpus) {
        const discovery = await discoverBrowserActionCorpusDescriptors(page)
        actionCorpusArtifact = browserActionCorpusArtifact(runPlan.actionCorpus, discovery.descriptors, now())
        actionCorpusArtifact.plan.diagnostics.push(...discovery.diagnostics)
        await artifactSession.writeJson("actionCorpus", "action-corpus.json", actionCorpusArtifact)
        const corpusSteps = actionCorpusArtifact.plan.steps
        steps.unshift(...corpusSteps)
        actionCorpusSummary = {
          schema: BROWSER_ACTION_CORPUS_SCHEMA,
          seed: actionCorpusArtifact.contract.seed,
          descriptorsDiscovered: actionCorpusArtifact.plan.observations.descriptorsDiscovered,
          descriptorsSelected: actionCorpusArtifact.plan.observations.descriptorsSelected,
          stepsPlanned: actionCorpusArtifact.plan.observations.stepsPlanned,
          artifact: "files/browser/action-corpus.json",
        }
      }
      if (runPlan.adaptiveExploration) {
        const adaptiveContract = {
          ...runPlan.adaptiveExploration,
          environment: requestedEnvironment,
          environmentDigest: browserEnvironmentDigest(requestedEnvironment),
          budgets: {
            ...runPlan.adaptiveExploration.budgets,
            maxDurationMs: Math.min(runPlan.adaptiveExploration.budgets.maxDurationMs, livenessRemainingWallTimeMs(startedAtMs, totalTimeoutMs)),
          },
        }
        const result = await exploreAdaptiveBrowserStateMachine({
          page,
          baseUrl: preview.effectiveOrigin,
          contract: adaptiveContract,
          observations: { consoleMessages, errors, network },
          navigationScope: topology.navigationScope,
          networkPolicy: topology.networkPolicy,
          signal: abortSignal,
          accessibilityCollector: adaptiveContract.accessibility ? createBrowserAccessibilityCollector(page, adaptiveContract.accessibility) : undefined,
          onAccessibilityFindingEvidence: adaptiveContract.accessibility ? async (scan) => {
            const basename = `accessibility-${String(scan.index).padStart(3, "0")}`
            const screenshotRef = `files/browser/${basename}.png`
            const fileBudget = Math.max(256, Math.floor(adaptiveContract.budgets.maxArtifactBytes / 4))
            const screenshot = await page.screenshot({ fullPage: true })
            if (screenshot.byteLength > fileBudget) {
              scan.diagnostics.push({ code: "browser_accessibility_screenshot_budget_exhausted", message: "The correlated screenshot exceeded its accessibility evidence byte bound and was omitted." })
              return {}
            }
            await artifactSession.writeGenerated("screenshot", `${basename}.png`, (path) => writeFile(path, screenshot))
            screenshots.push(screenshotRef)
            try {
              const snapshot = await captureBrowserActionDomSnapshot({
                artifactSession,
                finalUrl: page.url(),
                maxElements: Math.min(maxDomSnapshotElements, adaptiveContract.descriptorLimits.maxPerState),
                page,
                screenshotRef,
                snapshotRef: `files/browser/${basename}-dom.json`,
                selectors: [...new Set(scan.findings.map((finding) => finding.target.locator).filter((locator) => locator !== "body" && locator !== "document"))],
                viewport,
                maxArtifactBytes: fileBudget,
              })
              domSnapshots.push(snapshot)
              return { screenshot: screenshotRef, domSnapshot: snapshot.snapshot }
            } catch {
              scan.diagnostics.push({ code: "browser_accessibility_dom_budget_exhausted", message: "The correlated DOM snapshot exceeded its accessibility evidence byte bound and was omitted." })
              return { screenshot: screenshotRef }
            }
          } : undefined,
        })
        adaptiveExplorationArtifact = { schema: "wp-codebox/browser-adaptive-exploration-artifact/v1", contract: adaptiveContract, result, capturedAt: now() }
        boundAdaptiveExplorationArtifact(adaptiveExplorationArtifact, Math.max(512, Math.floor(adaptiveContract.budgets.maxArtifactBytes / 2)))
        await artifactSession.writeJson("adaptiveExploration", "adaptive-exploration.json", adaptiveExplorationArtifact)
        adaptiveExplorationSummary = {
          schema: BROWSER_ADAPTIVE_EXPLORATION_SCHEMA,
          seed: result.seed,
          status: result.status,
          states: result.summary.states,
          transitions: result.summary.transitions,
          findings: result.summary.findings,
          ...(result.summary.budgetExhausted ? { budgetExhausted: result.summary.budgetExhausted } : {}),
          artifact: "files/browser/adaptive-exploration.json",
        }
        finalUrl = page.url()
        if (result.findings.length > 0 && adaptiveContract.failOnFinding) {
          const findingRefs = result.findings.slice(0, 3).map((finding) => `${finding.fingerprint}@${finding.transitionId}`).join(", ")
          pendingError = new Error(`Adaptive browser exploration found ${result.findings.length} reproducible oracle failure(s): ${findingRefs}. Evidence: files/browser/adaptive-exploration.json`)
        }
      }
    }

    const stepIndexOffset = stepRecords.length
    for (const [loopIndex, step] of steps.entries()) {
      if (pendingError) break
      const index = loopIndex + stepIndexOffset
      const recordStartedAt = now()
      const recordStartedAtMs = Date.now()
      const videoOffsetStartedAt = videoStartedAt === undefined ? undefined : Math.max(0, Math.round(performance.now() - videoStartedAt))
      // Total-script timeout: stop before starting a step that would exceed the budget.
      if (totalTimeoutMs > 0 && recordStartedAtMs - startedAtMs >= totalTimeoutMs) {
        const timeoutError = new Error(`wordpress.browser-actions exceeded total timeout of ${totalTimeoutMs}ms before step ${index} (${step.kind})`)
        const serialized = serializeBrowserError("probe-error", timeoutError)
        errors.push(serialized)
        stepRecords.push({ ...browserStepRecord(index, step, "failed", recordStartedAt, recordStartedAtMs, page.url(), { error: serialized }), ...(videoOffsetStartedAt !== undefined ? { videoOffsetMs: { startMs: videoOffsetStartedAt, endMs: Math.max(videoOffsetStartedAt, Math.round(performance.now() - videoStartedAt!)) } } : {}) })
        pendingError = timeoutError
        break
      }
      try {
        if (step.kind === "callTool") {
          const result = await browserToolVerifierResult(step, index, recordStartedAt, runtimeSpec)
          const fileName = `verifier-step-${index}.json`
          await artifactSession.writeJson("verifierResults", fileName, result)
          const artifactPath = artifactSession.path(fileName)
          verifierResults.push({ step: result.step, status: result.status, artifact: artifactPath })
          if (result.status === "ok") {
            stepRecords.push({ ...browserStepRecord(index, step, "ok", recordStartedAt, recordStartedAtMs, page.url(), { verifierResult: artifactPath }), ...(videoOffsetStartedAt !== undefined ? { videoOffsetMs: { startMs: videoOffsetStartedAt, endMs: Math.max(videoOffsetStartedAt, Math.round(performance.now() - videoStartedAt!)) } } : {}) })
            continue
          }
          const serialized = serializeBrowserError("probe-error", new Error(result.error?.message ?? "wordpress.browser-actions callTool verifier failed"))
          errors.push(serialized)
          stepRecords.push({ ...browserStepRecord(index, step, "failed", recordStartedAt, recordStartedAtMs, page.url(), { verifierResult: artifactPath, error: serialized }), ...(videoOffsetStartedAt !== undefined ? { videoOffsetMs: { startMs: videoOffsetStartedAt, endMs: Math.max(videoOffsetStartedAt, Math.round(performance.now() - videoStartedAt!)) } } : {}) })
          pendingError = new Error(result.error?.message ?? "wordpress.browser-actions callTool verifier failed")
          break
        }
        const outcome = step.kind === "assertObservation"
          ? { assertion: executeBrowserObservationAssertion(step, consoleMessages, errors, network) }
          : await withBrowserCommandLiveness({
            command: "wordpress.browser-actions",
            phase: `step ${index} (${step.kind})`,
            operation: executeBrowserInteractionStep(page, step, preview.effectiveOrigin, stepTimeoutMs, async (fileName, write) => {
              await artifactSession.writeGenerated("screenshot", fileName, write)
              return { path: artifactSession.path(fileName), isDefault: fileName === "screenshot.png" }
            }, capture.has("video"), runPlan.presentation),
            policy: { wallTimeoutMs: Math.min(browserStepTimeoutMs(step, stepTimeoutMs), livenessRemainingWallTimeMs(startedAtMs, totalTimeoutMs)), idleTimeoutMs: 0 },
          })
        finalUrl = page.url()
        if (step.kind === "navigate") {
          requestedUrl = resolveBrowserPreviewUrl((step.url ?? "").trim(), preview.effectiveOrigin)
        }
        if (outcome.screenshot && capture.has("screenshot") && outcome.screenshotIsDefault) {
          screenshotSha256 = await fileSha256(screenshotPath)
        }
        if (outcome.screenshot && !outcome.screenshotIsDefault) {
          screenshots.push(outcome.screenshot)
        }
        if (outcome.screenshot && capture.has("dom-snapshot")) {
          domSnapshots.push(await captureBrowserActionDomSnapshot({
            artifactSession,
            finalUrl,
            maxElements: maxDomSnapshotElements,
            page,
            screenshotRef: outcome.screenshot,
            step: { index, kind: step.kind, ...(typeof step.name === "string" ? { name: step.name } : {}) },
            viewport,
          }))
        }
        // A failed expect/evaluate assertion is a clean step failure: no silent partial success.
        if (outcome.assertion && !outcome.assertion.passed) {
          stepRecords.push({ ...browserStepRecord(index, step, "failed", recordStartedAt, recordStartedAtMs, finalUrl, outcome), ...(videoOffsetStartedAt !== undefined ? { videoOffsetMs: { startMs: videoOffsetStartedAt, endMs: Math.max(videoOffsetStartedAt, Math.round(performance.now() - videoStartedAt!)) } } : {}) })
          pendingError = new Error(`wordpress.browser-actions ${step.kind} assertion failed at step ${index}`)
          break
        }
        stepRecords.push({ ...browserStepRecord(index, step, "ok", recordStartedAt, recordStartedAtMs, finalUrl, outcome), ...(videoOffsetStartedAt !== undefined ? { videoOffsetMs: { startMs: videoOffsetStartedAt, endMs: Math.max(videoOffsetStartedAt, Math.round(performance.now() - videoStartedAt!)) } } : {}) })
      } catch (error) {
        const serialized = serializeBrowserError("probe-error", error)
        errors.push(serialized)
        stepRecords.push({ ...browserStepRecord(index, step, "failed", recordStartedAt, recordStartedAtMs, page.url(), { error: serialized }), ...(videoOffsetStartedAt !== undefined ? { videoOffsetMs: { startMs: videoOffsetStartedAt, endMs: Math.max(videoOffsetStartedAt, Math.round(performance.now() - videoStartedAt!)) } } : {}) })
        pendingError ??= error instanceof Error ? error : new Error(String(error))
        if (isBrowserCommandLivenessError(pendingError)) {
          await page.close().catch(() => undefined)
        }
        break
      }
    }

    await stopCpuProfile()

    if (capture.has("html")) {
      try {
        const captureBudgetMs = Math.min(
          runPlan.adaptiveExploration?.stabilization.maxWaitMs ?? stepTimeoutMs,
          livenessRemainingWallTimeMs(startedAtMs, totalTimeoutMs),
        )
        adaptiveCaptureBudgetMs = captureBudgetMs
        const captureResult = await captureBrowserPageHtml(page, navigationTracker, captureBudgetMs)
        if (captureResult.status === "captured") {
          await artifactSession.writeText("html", "snapshot.html", captureResult.html)
          htmlSha256 = sha256(Buffer.from(captureResult.html, "utf8"))
        } else if (adaptiveExplorationArtifact) {
          adaptiveCaptureNavigationUnsettled = true
          adaptiveExplorationArtifact.result.status = "incomplete"
          adaptiveExplorationArtifact.result.diagnostics.unshift({
            code: "browser_adaptive_capture_navigation_unsettled",
            message: "Adaptive exploration ended while document navigation remained active; HTML capture was omitted and partial browser evidence was retained.",
            metadata: { attempts: captureResult.attempts, budgetMs: captureBudgetMs, waitedMs: captureResult.waitedMs, reason: captureResult.reason },
          })
          adaptiveExplorationArtifact.result.diagnostics.splice(adaptiveExplorationArtifact.contract.descriptorLimits.maxDiagnostics)
          boundAdaptiveExplorationArtifact(adaptiveExplorationArtifact, Math.max(512, Math.floor(adaptiveExplorationArtifact.contract.budgets.maxArtifactBytes / 2)))
          await artifactSession.writeJson("adaptiveExploration", "adaptive-exploration.json", adaptiveExplorationArtifact)
          if (adaptiveExplorationSummary) adaptiveExplorationSummary.status = "incomplete"
        } else {
          throw new Error(captureResult.reason)
        }
      } catch (error) {
        const serialized = serializeBrowserError("probe-error", error)
        errors.push(serialized)
        if (!pendingError) {
          pendingError = error instanceof Error ? error : new Error(String(error))
        }
      }
    }

    if (capture.has("screenshot")) {
      try {
        const screenshotCaptureBudgetMs = adaptiveCaptureNavigationUnsettled ? Math.min(adaptiveCaptureBudgetMs, livenessRemainingWallTimeMs(startedAtMs, totalTimeoutMs)) : 0
        if (adaptiveCaptureNavigationUnsettled && screenshotCaptureBudgetMs <= 0) throw new Error("Adaptive screenshot capture budget was exhausted before capture started.")
        if (adaptiveCaptureNavigationUnsettled) {
          const screenshot = await withBrowserCommandLiveness({
            command: "wordpress.browser-actions",
            phase: "adaptive partial screenshot capture",
            operation: page.screenshot({ fullPage: true }),
            policy: { wallTimeoutMs: screenshotCaptureBudgetMs, idleTimeoutMs: 0 },
          })
          await artifactSession.writeBuffer("screenshot", "screenshot.png", screenshot)
        } else {
          await artifactSession.writeGenerated("screenshot", "screenshot.png", (path) => page.screenshot({ path, fullPage: true }).then(() => undefined))
        }
        screenshotSha256 = await fileSha256(screenshotPath)
        if (capture.has("dom-snapshot")) {
          domSnapshots.push(await captureBrowserActionDomSnapshot({
            artifactSession,
            finalUrl,
            maxElements: maxDomSnapshotElements,
            page,
            screenshotRef: "files/browser/screenshot.png",
            snapshotRef: "files/browser/dom-snapshot.json",
            viewport,
          }))
        }
      } catch (error) {
        const serialized = serializeBrowserError("probe-error", error)
        errors.push(serialized)
        if (adaptiveCaptureNavigationUnsettled && adaptiveExplorationArtifact) {
          adaptiveExplorationArtifact.result.diagnostics.unshift({
            code: "browser_adaptive_capture_screenshot_unavailable",
            message: "Screenshot capture did not settle inside the remaining adaptive capture budget; other partial browser evidence was retained.",
            metadata: { budgetMs: adaptiveCaptureBudgetMs, reason: error instanceof Error ? error.message : String(error) },
          })
          adaptiveExplorationArtifact.result.diagnostics.splice(adaptiveExplorationArtifact.contract.descriptorLimits.maxDiagnostics)
          boundAdaptiveExplorationArtifact(adaptiveExplorationArtifact, Math.max(512, Math.floor(adaptiveExplorationArtifact.contract.budgets.maxArtifactBytes / 2)))
          await artifactSession.writeJson("adaptiveExploration", "adaptive-exploration.json", adaptiveExplorationArtifact)
        } else if (!pendingError) {
          pendingError = error instanceof Error ? error : new Error(String(error))
        }
      }
    }
  } catch (error) {
    pendingError ??= error instanceof Error ? error : new Error(String(error))
    errors.push(serializeBrowserError("probe-error", error))
  } finally {
    await stopCpuProfile().catch((error) => errors.push(serializeBrowserError("probe-error", error)))
    await settleBrowserNetworkTasks(networkTasks, livenessPolicy.networkSettleTimeoutMs).catch((error) => errors.push(serializeBrowserError("probe-error", error)))
    await removeRequestRules?.()
    if (installedTransportFaults) {
      await installedTransportFaults.dispose().then((report) => { transportFaultReport = report }).catch((error) => {
        const cleanupError = error instanceof Error ? error : new Error(String(error))
        errors.push(serializeBrowserError("probe-error", cleanupError))
        pendingError ??= cleanupError
      })
    }
    if (activePage && resolvedEnvironment) environmentEvidence = await observePlaywrightBrowserEnvironment(activePage, requestedEnvironment, resolvedEnvironment).catch(() => environmentEvidence)
    if (videoCaptureTask) {
      videoFinishedAt = performance.now()
      stopVideoCapture = true
      await videoCaptureTask
    }
    const cleanupBrowser = session ? { close: async () => {} } : { close: async () => { await environmentRuntime?.close(); await browser.close() } }
    for (const routeError of await closeBrowserAndDrainPreviewRoutes(cleanupBrowser, routeTracker)) {
      errors.push(serializeBrowserError("probe-error", routeError))
      if (browserPreviewCleanupErrorIsFatal(routeError)) pendingError ??= routeError
    }
    if (videoCaptureTask) {
      try {
        videoFinishedAt ??= performance.now()
        if (videoFrameError) throw videoFrameError
        if (videoFrameCount === 0) throw new Error("wordpress.browser-actions capture=video-quality=high produced no frames")
        const frames = join(videoStagingDirectory, "frames")
        const output = join(videoStagingDirectory, "high-quality.webm")
        const ffmpeg = await browserFfmpegPath()
        // Frames are piped as MJPEG and encoded as VP8 so the encoder works with
        // Playwright's bundled minimal ffmpeg (VP8 encoder, image2pipe + mjpeg
        // decoder only) as well as a full system build. Quality-first settings
        // replace the realtime recorder's ~1 Mbps warm-up.
        const frameFiles = (await readdir(frames)).filter((entry) => entry.endsWith(".jpg")).sort().map((entry) => join(frames, entry))
        // Screencast frames arrive only when the page repaints. Resample them
        // onto a constant 30fps timeline anchored at the recording origin (the
        // same origin step markers use): each output tick shows the latest
        // frame painted at or before it.
        const durationMs = Math.max(1, (videoFinishedAt ?? performance.now()) - (videoStartedAt ?? videoRecordingOrigin ?? performance.now()))
        const timeline = highVideoFrameTimeline(videoFrameTimes.slice(0, frameFiles.length), videoStartedWallAt ?? videoFrameTimes[0] ?? 0, durationMs, HIGH_VIDEO_FPS)
        await runFfmpeg(ffmpeg, ["-y", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(HIGH_VIDEO_FPS), "-i", "pipe:0", "-c:v", "libvpx-vp9", "-row-mt", "1", "-deadline", "good", "-cpu-used", "2", "-crf", "4", "-b:v", "40M", "-qmin", "0", "-qmax", "12", "-pix_fmt", "yuv420p", "-an", output], timeline.map((index) => frameFiles[index]!))
        await artifactSession.writeGenerated("video", "video.webm", (path) => copyFile(output, path))
        videoSaved = true
      } catch (error) {
        errors.push(serializeBrowserError("probe-error", error))
        pendingError ??= error instanceof Error ? error : new Error(String(error))
      }
    } else if (videoRecording) {
      // Playwright finalizes a recording on context close and names it itself. The
      // recording is adopted from its staging directory rather than through
      // video.saveAs(), which requires a browser connection that cleanup has closed.
      try {
        videoFinishedAt = performance.now()
        const source = await videoRecording.path()
        const recording = await stat(source)
        if (!recording.isFile() || recording.size === 0) throw new Error("wordpress.browser-actions capture=video produced an empty recording")
        await artifactSession.writeGenerated("video", "video.webm", (path) => copyFile(source, path))
        const adopted = await stat(artifactSession.absolutePath("video.webm"))
        if (!adopted.isFile() || adopted.size === 0) throw new Error("wordpress.browser-actions capture=video adopted an empty recording")
        videoSaved = true
      } catch (error) {
        errors.push(serializeBrowserError("probe-error", error))
        videoCaptureFailed = true
        pendingError ??= error instanceof Error ? error : new Error(String(error))
      }
    }
    if (capture.has("steps")) {
      await artifactSession.writeJsonLines("steps", "steps.jsonl", stepRecords)
    }
    if (capture.has("console")) {
      await artifactSession.writeJsonLines("console", "console.jsonl", consoleMessages)
    }
    if (capture.has("errors") || videoCaptureFailed) {
      await artifactSession.writeJsonLines("errors", "errors.jsonl", errors)
    }
    if (capture.has("network")) {
      await artifactSession.writeJsonLines("network", "network.jsonl", network)
      await artifactSession.writeJson("requestCoverage", "request-coverage.json", browserRequestCoverageArtifact(network, startedAt))
      await artifactSession.writeJson("waterfall", "waterfall.json", browserProbeWaterfallArtifact(network, startedAt))
    }
    if (capture.has("websocket")) {
      await artifactSession.writeJson("websocket", "websocket.json", browserProbeWebSocketArtifact(webSockets, startedAt))
    }
    if (cpuProfile) await writeBrowserCpuProfileArtifacts(artifactSession, cpuProfile)
    if (transportFaultReport) await artifactSession.writeJson("transportFaults", "transport-faults.json", transportFaultReport)
    const requestRulesEvidence = requestRulesEngine?.evidence()
    if (requestRulesEvidence) await artifactSession.writeJson("requestRules", "request-rules.json", requestRulesEvidence)

    const redirectDiagnostics = browserRedirectDiagnosticsArtifact({
      artifactPath: "files/browser/redirect-diagnostics.json",
      error: pendingError,
      finalAttemptedUrl: finalUrl,
      network,
      requestedUrl,
    })
    if (redirectDiagnostics) {
      await artifactSession.writeJson("redirectDiagnostics", "redirect-diagnostics.json", redirectDiagnostics)
    }
    const redirectDiagnosticsSummary = redirectDiagnostics?.summary

    const wordpressDiagnostics = await browserWordPressDiagnosticsArtifact({
      artifactPath: "files/browser/wordpress-diagnostics.json",
      network,
      ready: wordpressDiagnosticsReady,
      server: sitePhp?.server,
    })
    if (wordpressDiagnostics) {
      await artifactSession.writeJson("wordpressDiagnostics", "wordpress-diagnostics.json", wordpressDiagnostics)
    }
    const wordpressDiagnosticsSummary = wordpressDiagnostics?.summary

    const assertions = browserAssertionsSummary(stepRecords)
    const videoMarkers = stepRecords.flatMap((record) => {
      if (!record.videoOffsetMs) return []
      const markerName = record.kind === "screenshot" ? record.name ?? record.marker : record.marker
      return (record.kind === "screenshot" && typeof record.name === "string" && record.name.length > 0) || record.marker ? [{ index: record.index, kind: record.kind, ...(markerName ? { name: markerName } : {}), ...record.videoOffsetMs }] : []
    })
    const videoSummary = capture.has("video") ? {
      path: "files/browser/video.webm",
      width: videoDimensions?.width ?? 0,
      height: videoDimensions?.height ?? 0,
      fps: 30,
      durationMs: Math.max(0, Math.round((videoFinishedAt ?? performance.now()) - (videoStartedAt ?? performance.now()))),
      markers: videoMarkers,
    } : undefined
    artifact = {
      artifactType: "actions",
      requestedUrl,
      url: requestedUrl,
      preview,
      ...(siteTarget.previewProxyDiagnostics ? { previewProxy: siteTarget.previewProxyDiagnostics } : {}),
      ...(browserPreviewNetworkPolicyIsActive(networkPolicy) ? { networkPolicy: browserPreviewNetworkPolicySummary(networkPolicy) } : {}),
      ...topology.origins,
      files: {
        ...(capture.has("steps") ? { steps: "files/browser/steps.jsonl" } : {}),
        ...(capture.has("console") ? { console: "files/browser/console.jsonl" } : {}),
        ...(capture.has("errors") || videoCaptureFailed ? { errors: "files/browser/errors.jsonl" } : {}),
		...(htmlSha256 ? { html: "files/browser/snapshot.html" } : {}),
		...(capture.has("network") ? { network: "files/browser/network.jsonl" } : {}),
		...(capture.has("network") ? { requestCoverage: "files/browser/request-coverage.json" } : {}),
		...(capture.has("network") ? { waterfall: "files/browser/waterfall.json" } : {}),
        ...(capture.has("websocket") ? { websocket: "files/browser/websocket.json" } : {}),
        ...(cpuProfile ? { cpuProfile: "files/browser/cpu-profile.cpuprofile", cpuProfileSummary: "files/browser/cpu-profile-summary.json" } : {}),
        ...(redirectDiagnostics ? { redirectDiagnostics: "files/browser/redirect-diagnostics.json" } : {}),
        ...(screenshotSha256 ? { screenshot: "files/browser/screenshot.png" } : {}),
        ...(screenshots.length > 0 ? { screenshots } : {}),
        ...(domSnapshots.length > 0 ? { domSnapshots: domSnapshots.map((snapshot) => snapshot.snapshot) } : {}),
        ...(verifierResults.length > 0 ? { verifierResults: verifierResults.map((result) => result.artifact) } : {}),
        ...(actionCorpusArtifact ? { actionCorpus: "files/browser/action-corpus.json" } : {}),
        ...(adaptiveExplorationArtifact ? { adaptiveExploration: "files/browser/adaptive-exploration.json" } : {}),
        ...(wordpressDiagnostics ? { wordpressDiagnostics: "files/browser/wordpress-diagnostics.json" } : {}),
        ...(transportFaultReport ? { transportFaults: "files/browser/transport-faults.json" } : {}),
        ...(requestRulesEvidence ? { requestRules: "files/browser/request-rules.json" } : {}),
        summary: "files/browser/action-summary.json",
      },
      summary: {
        actions: stepRecords.length,
        steps: stepRecords.length,
        ...(assertions.total > 0 ? { assertions } : {}),
        consoleMessages: consoleMessages.length,
        errors: errors.length,
        finalUrl,
        htmlSnapshot: Boolean(htmlSha256),
        ...(siteTarget.previewProxyDiagnostics ? { previewProxy: siteTarget.previewProxyDiagnostics } : {}),
        ...(browserPreviewNetworkPolicyIsActive(networkPolicy) ? { networkPolicy: browserPreviewNetworkPolicySummary(networkPolicy) } : {}),
        ...(domSnapshots.length > 0 ? { domSnapshots } : {}),
        ...(verifierResults.length > 0 ? { verifierResults } : {}),
        ...(actionCorpusSummary ? { actionCorpus: actionCorpusSummary } : {}),
        ...(adaptiveExplorationSummary ? { adaptiveExploration: adaptiveExplorationSummary } : {}),
        liveness: { wallTimeoutMs: totalTimeoutMs, networkSettleTimeoutMs: livenessPolicy.networkSettleTimeoutMs },
        networkEvents: network.length,
        ...(capture.has("websocket") ? { webSockets: browserProbeWebSocketSummary(webSockets) } : {}),
        ...(cpuProfile ? { cpuProfile: cpuProfile.summary.totals } : {}),
        ...(redirectDiagnosticsSummary ? { redirectDiagnostics: redirectDiagnosticsSummary } : {}),
        ...(wordpressDiagnosticsSummary ? { wordpressDiagnostics: wordpressDiagnosticsSummary } : {}),
        ...(transportFaultReport ? { transportFaults: browserTransportFaultSummary(transportFaultReport) } : {}),
        ...(requestRulesEvidence ? { requestRules: browserRequestRulesSummary(requestRulesEvidence) } : {}),
        replayability: browserProbeReplayability(capture),
        screenshot: Boolean(screenshotSha256),
        ...(capture.has("video") ? { video: videoSaved } : {}),
        auth: authSummary,
        ...(siteTargetEvidence ? { target: siteTargetEvidence } : {}),
        environment: environmentEvidence,
        viewport,
      },
    }
    await artifactSession.writeJson("summary", "action-summary.json", {
      schema: "wp-codebox/browser-actions/v1",
      ...(siteTargetEvidence ? { target: siteTargetEvidence } : {}),
      requestedUrl,
      preview,
      ...(siteTarget.previewProxyDiagnostics ? { previewProxy: siteTarget.previewProxyDiagnostics } : {}),
      finalUrl,
      capture: [...capture].sort(),
      stepTimeoutMs,
      totalTimeoutMs,
      networkSettleTimeoutMs: livenessPolicy.networkSettleTimeoutMs,
      steps: stepRecords,
      ...(videoSummary ? { video: videoSummary } : {}),
      ...(assertions.total > 0 ? { assertions } : {}),
      startedAt,
      finishedAt: now(),
      files: artifact.files,
      hashes: {
        ...(htmlSha256 ? { html: { algorithm: "sha256", value: htmlSha256 } } : {}),
        ...(screenshotSha256 ? { screenshot: { algorithm: "sha256", value: screenshotSha256 } } : {}),
      },
      limits: {
        maxDomSnapshotElements,
      },
      ...(redirectDiagnosticsSummary ? { redirectDiagnostics: redirectDiagnosticsSummary } : {}),
      ...(wordpressDiagnosticsSummary ? { wordpressDiagnostics: wordpressDiagnosticsSummary } : {}),
      ...(transportFaultReport ? { transportFaults: browserTransportFaultSummary(transportFaultReport) } : {}),
      ...(verifierResults.length > 0 ? { verifierResults } : {}),
      ...(actionCorpusArtifact ? { actionCorpus: actionCorpusArtifact.plan } : {}),
      ...(adaptiveExplorationArtifact ? { adaptiveExploration: adaptiveExplorationArtifact.result } : {}),
      viewport,
      environment: environmentEvidence,
      summary: artifact.summary,
    })
    abortSignal?.removeEventListener("abort", abortHandler)
    navigationTracker?.dispose()
  }

  if (pendingError) {
    if (!artifact) {
      throw pendingError
    }
    throw new BrowserCommandArtifactError(`wordpress.browser-actions failed after ${stepRecords.length} step(s): ${pendingError.message}`, artifact)
  }
  if (!artifact) {
    throw new Error("wordpress.browser-actions did not produce a browser artifact")
  }

  return browserCommandResult(artifact, {
      command: "wordpress.browser-actions",
      requestedUrl,
      preview,
      ...(siteTarget.previewProxyDiagnostics ? { previewProxy: siteTarget.previewProxyDiagnostics } : {}),
      finalUrl: artifact.summary.finalUrl ?? finalUrl,
      files: artifact.files,
      summary: artifact.summary,
      steps: stepRecords,
  })
}

export function browserToolVerifierUnsupportedResult(step: BrowserInteractionStep, index: number, startedAt: string): BrowserToolVerifierResult {
  const tool = typeof step.tool === "string" ? step.tool : "unknown/unknown"
  return browserToolVerifierUnsupportedResultWithError(step, index, startedAt, "browser-call-tool-bridge-unavailable", "wordpress.browser-actions validated a callTool step, but this runtime does not expose a host-tool execution bridge inside browser automation.")
}

export async function browserToolVerifierResult(step: BrowserInteractionStep, index: number, startedAt: string, runtimeSpec: RuntimeCreateSpec): Promise<BrowserToolVerifierResult> {
  const tool = typeof step.tool === "string" ? step.tool : "unknown/unknown"
  const input = step.input ?? null
  const registry = hostToolLookupFromRuntimeSpec(runtimeSpec)

  try {
    assertRuntimeCommandAllowed(tool, runtimeSpec.policy)
  } catch (error) {
    return browserToolVerifierUnsupportedResultWithError(step, index, startedAt, "browser-call-tool-policy-denied", error instanceof Error ? error.message : String(error))
  }

  if (!registry) {
    return browserToolVerifierUnsupportedResult(step, index, startedAt)
  }

  const definition = registry.get(tool)
  if (!definition) {
    return browserToolVerifierUnsupportedResultWithError(step, index, startedAt, "browser-call-tool-unregistered", `wordpress.browser-actions callTool requested an unregistered host tool: ${tool}`)
  }

  const result = await executeHostTool(definition, input, {
    tool,
    policyCommand: tool,
    metadata: { browserActionStep: index },
  })

  return {
    schema: BROWSER_TOOL_VERIFIER_RESULT_SCHEMA,
    status: result.status,
    step: { index, kind: "callTool", tool },
    tool,
    inputSummary: browserToolVerifierInputSummary(input),
    result: result as unknown as JsonValue,
    ...(result.status === "error" ? { error: { code: result.error.code, message: result.error.message } } : {}),
    evidence: browserToolVerifierEvidence(),
    startedAt,
    finishedAt: now(),
  }
}

function hostToolLookupFromRuntimeSpec(runtimeSpec: RuntimeCreateSpec): HostToolLookup | undefined {
  const hostTools = runtimeSpec.hostTools as unknown
  if (hostTools instanceof HostToolRegistry) {
    return hostTools
  }
  if (Array.isArray(hostTools)) {
    return createHostToolRegistry(hostTools as HostToolDefinition[])
  }
  if (isHostToolLookup(hostTools)) {
    return hostTools
  }
  return undefined
}

function isHostToolLookup(value: unknown): value is HostToolLookup {
  return Boolean(value) && typeof value === "object" && typeof (value as { get?: unknown }).get === "function"
}

function browserToolVerifierUnsupportedResultWithError(step: BrowserInteractionStep, index: number, startedAt: string, code: string, message: string): BrowserToolVerifierResult {
  const tool = typeof step.tool === "string" ? step.tool : "unknown/unknown"
  return {
    schema: BROWSER_TOOL_VERIFIER_RESULT_SCHEMA,
    status: "unsupported",
    step: { index, kind: "callTool", tool },
    tool,
    inputSummary: browserToolVerifierInputSummary(step.input ?? null),
    error: {
      code,
      message,
    },
    evidence: browserToolVerifierEvidence(),
    startedAt,
    finishedAt: now(),
  }
}

function browserToolVerifierEvidence(): BrowserToolVerifierResult["evidence"] {
  return {
    redaction: {
      policy: "required",
      sensitive: true,
      reason: "Browser verifier artifacts can include caller tool names, input shapes, URLs, page state, host-tool outputs, or external verification diagnostics.",
    },
    rawInputSerialized: false,
    rawSecretsSerialized: false,
  }
}

async function browserActionsRunPlanFromArgs(args: string[], artifactRoot: string): Promise<BrowserActionsRunPlan> {
  const capture = new Set(commaListArg(args, "capture"))
  if (capture.size === 0) {
    capture.add("steps")
    capture.add("console")
    capture.add("errors")
    capture.add("network")
    capture.add("html")
    capture.add("screenshot")
    capture.add("dom-snapshot")
  }
  const argumentEnvironment = await browserEnvironmentFromArgs(args)
  const adaptiveExplorationPlan = browserAdaptiveExplorationFromArgs(args, argumentEnvironment)
  return {
    initialUrl: argValue(args, "url")?.trim(),
    steps: await browserInteractionStepsFromArgs(args),
    capture,
    stepTimeoutMs: durationArg(args, "step-timeout", BROWSER_STEP_DEFAULT_TIMEOUT_MS),
    totalTimeoutMs: durationArg(args, "timeout", BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS),
    networkSettleTimeoutMs: durationArg(args, "network-settle-timeout", browserCommandLivenessPolicy().networkSettleTimeoutMs),
    requestedViewport: viewportArg(args, "viewport"),
    videoSize: browserVideoSizeArg(args),
    videoQuality: browserVideoQualityArg(args),
    requestedEnvironment: adaptiveExplorationPlan.requestedEnvironment,
    authRequest: browserAuthRequest(args),
    loginRequest: browserWordPressLoginRequest(args, "wordpress.browser-actions"),
    storageStateImport: await browserStorageStateImportFromArgs(args, "wordpress.browser-actions", artifactRoot),
    maxDomSnapshotElements: positiveIntegerArg(args, "max-dom-snapshot-elements", 160),
    actionCorpus: browserActionCorpusFromArgs(args),
    adaptiveExploration: adaptiveExplorationPlan.contract,
    presentation: await browserPresentationFromArgs(args),
    annotationTheme: await browserAnnotationThemeFromArgs(args),
    transportFaults: await transportFaultModelFromArg(args),
    cpuProfileIntervalUs: browserCpuProfileIntervalArg(args),
    requestRules: await browserRequestRulesFromArgs(args),
  }
}

const HIGH_VIDEO_FPS = 30

/**
 * Map a constant-rate output timeline onto variable-rate screencast frames.
 * Returns, for each output tick, the index of the latest frame painted at or
 * before that tick (the first frame before any paint).
 */
export function highVideoFrameTimeline(frameTimesMs: number[], originMs: number, durationMs: number, fps: number): number[] {
  if (frameTimesMs.length === 0) return []
  const ticks = Math.max(1, Math.round((durationMs / 1000) * fps))
  const out: number[] = []
  let cursor = 0
  for (let tick = 0; tick < ticks; tick++) {
    const at = originMs + (tick * 1000) / fps
    while (cursor + 1 < frameTimesMs.length && frameTimesMs[cursor + 1]! <= at) cursor++
    out.push(cursor)
  }
  return out
}

function browserVideoQualityArg(args: string[]): "default" | "high" {
  const value = argValue(args, "video-quality")?.trim() ?? "default"
  if (value !== "default" && value !== "high") throw new Error("wordpress.browser-actions video-quality must be default or high")
  return value
}

async function browserFfmpegPath(): Promise<string> {
  // Prefer an explicit override, then the ffmpeg Playwright installs next to
  // its browsers (present wherever video capture already works), then PATH.
  const candidates = [process.env.FFMPEG_PATH].filter((candidate): candidate is string => Boolean(candidate))
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache", "ms-playwright")
  const binary = process.platform === "linux" ? "ffmpeg-linux" : process.platform === "darwin" ? "ffmpeg-mac" : "ffmpeg-win64.exe"
  for (const entry of (await readdir(browsersPath).catch(() => [] as string[])).sort().reverse()) {
    if (entry.startsWith("ffmpeg-")) candidates.push(join(browsersPath, entry, binary))
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.push(join(directory, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"))
  }
  for (const candidate of candidates) {
    if (await access(candidate, fsConstants.X_OK).then(() => true, () => false)) return candidate
  }
  throw new Error("video-quality=high requires ffmpeg: install Playwright's ffmpeg (npx playwright install ffmpeg), put ffmpeg on PATH, or set FFMPEG_PATH")
}

function runFfmpeg(command: string, args: string[], stdinFiles: string[] = []): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] })
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000) })
    child.once("error", reject)
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited with status ${code}: ${stderr.trim()}`)))
    child.stdin?.on("error", () => { /* surfaced through the exit status */ })
    void (async () => {
      for (const file of stdinFiles) {
        const chunk = await readFile(file)
        if (!child.stdin?.write(chunk)) await new Promise((resume) => child.stdin?.once("drain", resume))
      }
      child.stdin?.end()
    })().catch((error) => { child.kill(); reject(error) })
  })
}

async function browserAnnotationThemeFromArgs(args: string[]): Promise<BrowserAnnotationTheme | undefined> {
  const raw = argValue(args, "annotation-theme-json")
  if (!raw) return undefined
  const value: unknown = JSON.parse(raw.startsWith("@") ? await readFile(resolveCommandPath(raw.slice(1)), "utf8") : raw)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("annotation-theme-json must be an object")
  return value as BrowserAnnotationTheme
}

const BROWSER_VIDEO_MAX_PIXELS = 8_294_400

function browserVideoSizeArg(args: string[]): { width: number; height: number } | undefined {
  const raw = argValue(args, "video-size")?.trim()
  if (!raw) return undefined
  const match = /^(\d+)x(\d+)$/i.exec(raw)
  if (!match) throw new Error("wordpress.browser-actions video-size must be <width>x<height>")
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) throw new Error("wordpress.browser-actions video-size dimensions must be positive integers")
  return browserVideoSize({ width, height }, undefined)
}

function browserVideoSize(explicit: { width: number; height: number } | undefined, viewport: { width: number; height: number } | undefined): { width: number; height: number } | undefined {
  const requested = explicit ?? viewport
  if (!requested) return undefined
  const size = requested
  const factor = Math.min(1, Math.sqrt(BROWSER_VIDEO_MAX_PIXELS / (size.width * size.height)))
  return { width: Math.max(1, Math.floor(size.width * factor)), height: Math.max(1, Math.floor(size.height * factor)) }
}

async function browserPresentationFromArgs(args: string[]): Promise<BrowserPresentation | undefined> {
  const raw = argValue(args, "presentation-json")
  if (!raw) return undefined
  const text = raw.startsWith("@") ? await readFile(resolveCommandPath(raw.slice(1)), "utf8") : raw
  return validateBrowserPresentation(JSON.parse(text))
}

export async function browserEnvironmentFromArgs(args: string[]): Promise<BrowserEnvironment> {
  const raw = argValue(args, "browser-environment-json")
  let declared: BrowserEnvironment = {}
  if (raw) {
    const text = raw.startsWith("@") ? await readFile(resolveCommandPath(raw.slice(1)), "utf8") : raw
    declared = JSON.parse(text) as BrowserEnvironment
  }
  return browserEnvironmentFromValues(args, declared)
}

function browserEnvironmentFromValues(args: string[], declared: BrowserEnvironment): BrowserEnvironment {
  const viewport = viewportArg(args, "viewport")
  const device = argValue(args, "device")?.trim()
  const userAgent = argValue(args, "user-agent")?.trim()
  const permissions = commaListArg(args, "permissions")
  const locale = argValue(args, "locale")?.trim()
  const timezone = argValue(args, "timezone")?.trim()
  const deviceScaleFactorRaw = argValue(args, "device-scale-factor")?.trim()
  const isMobile = argValue(args, "is-mobile") === undefined ? undefined : strictBooleanArg(args, "is-mobile", false)
  const hasTouch = argValue(args, "has-touch") === undefined ? undefined : strictBooleanArg(args, "has-touch", false)
  const geolocation = browserActionGeolocation(args)
  return browserEnvironment({
    ...declared,
    ...(viewport ? { viewport } : {}),
    ...(device ? { device } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(permissions.length > 0 ? { permissions } : {}),
    ...(deviceScaleFactorRaw ? { deviceScaleFactor: Number(deviceScaleFactorRaw) } : {}),
    ...(isMobile !== undefined ? { isMobile } : {}),
    ...(hasTouch !== undefined ? { hasTouch } : {}),
    ...(locale ? { locale } : {}),
    ...(timezone ? { timezone } : {}),
    ...(geolocation ? { geolocation } : {}),
  })
}

function browserActionGeolocation(args: string[]): BrowserEnvironment["geolocation"] {
  const latitudeRaw = argValue(args, "geolocation-latitude")?.trim()
  const longitudeRaw = argValue(args, "geolocation-longitude")?.trim()
  const accuracyRaw = argValue(args, "geolocation-accuracy")?.trim()
  const permissionRaw = argValue(args, "geolocation-permission")?.trim()
  if (!latitudeRaw && !longitudeRaw && !accuracyRaw && !permissionRaw) return undefined
  if (!latitudeRaw || !longitudeRaw) throw new Error("wordpress.browser-actions geolocation requires both geolocation-latitude and geolocation-longitude.")
  return browserGeolocation({
    latitude: Number(latitudeRaw),
    longitude: Number(longitudeRaw),
    ...(accuracyRaw ? { accuracy: Number(accuracyRaw) } : {}),
    permission: (permissionRaw ?? "prompt") as BrowserGeolocationPermissionState | "default",
  })
}

function browserActionCorpusFromArgs(args: string[]): BrowserActionCorpusContract | undefined {
  const raw = argValue(args, "action-corpus-json")
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined
  const parsed = JSON.parse(raw) as Record<string, unknown>
  return browserActionCorpusContract(parsed)
}

function browserAdaptiveExplorationFromArgs(args: string[], argumentEnvironment: BrowserEnvironment): { contract?: BrowserAdaptiveExplorationContract; requestedEnvironment: BrowserEnvironment } {
  const raw = argValue(args, "adaptive-exploration-json")
  if (typeof raw !== "string" || raw.trim().length === 0) return { requestedEnvironment: argumentEnvironment }
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const contract = browserAdaptiveExplorationContract(parsed)
  if (Object.prototype.hasOwnProperty.call(parsed, "environment")) {
    if (browserEnvironmentArgsDeclared(args)) {
      throw new Error("wordpress.browser-actions adaptive-exploration-json environment cannot be combined with outer browser environment arguments")
    }
    return { contract, requestedEnvironment: contract.environment }
  }
  return { contract, requestedEnvironment: argumentEnvironment }
}

function browserEnvironmentArgsDeclared(args: string[]): boolean {
  const names = new Set(["browser-environment-json", "viewport", "device", "user-agent", "permissions", "locale", "timezone", "device-scale-factor", "is-mobile", "has-touch", "geolocation-latitude", "geolocation-longitude", "geolocation-accuracy", "geolocation-permission"])
  return args.some((arg) => names.has(arg.slice(0, arg.indexOf("="))))
}

async function captureBrowserActionDomSnapshot({
  artifactSession,
  finalUrl,
  maxElements,
  page,
  screenshotRef,
  snapshotRef,
  step,
  selectors = [],
  maxArtifactBytes,
  viewport,
}: {
  artifactSession: BrowserArtifactSession
  finalUrl: string
  maxElements: number
  page: Page
  screenshotRef: string
  snapshotRef?: string
  step?: { index: number; name?: string; kind: string }
  selectors?: string[]
  maxArtifactBytes?: number
  viewport: BrowserProbeViewport | null
}): Promise<{ screenshot: string; snapshot: string; step?: { index: number; name?: string; kind: string }; elementCount: number; capturedElements: number; truncated: boolean }> {
  const sanitizedName = step?.name ? sanitizeScreenshotName(step.name) : undefined
  const relativeSnapshotRef = snapshotRef ?? `files/browser/dom-snapshot-${sanitizedName || `step-${step?.index ?? 0}`}.json`
  const snapshotFileName = relativeSnapshotRef.replace(/^files\/browser\//, "")
  const snapshot = await captureBrowserDomSnapshot(page, maxElements, selectors)
  const artifact: BrowserDomSnapshotArtifact = {
    schema: "wp-codebox/browser-dom-snapshot/v1",
    command: "wordpress.browser-actions",
    screenshot: screenshotRef,
    ...(step ? { step } : {}),
    finalUrl,
    viewport,
    capturedAt: now(),
    limits: { maxElements },
    summary: {
      elementCount: snapshot.elementCount,
      capturedElements: snapshot.capturedElements.length,
      truncated: snapshot.truncated,
    },
    snapshot,
  }
  if (maxArtifactBytes) {
    while (artifact.snapshot.capturedElements.length > 0 && Buffer.byteLength(JSON.stringify(artifact)) > maxArtifactBytes) {
      artifact.snapshot.capturedElements.pop()
      artifact.snapshot.truncated = true
      artifact.summary.capturedElements = artifact.snapshot.capturedElements.length
      artifact.summary.truncated = true
    }
    if (Buffer.byteLength(JSON.stringify(artifact)) > maxArtifactBytes) throw new Error("Accessibility DOM evidence exceeded its byte bound.")
  }
  await artifactSession.writeJson("domSnapshots", snapshotFileName, artifact)
  return {
    screenshot: screenshotRef,
    snapshot: relativeSnapshotRef,
    ...(step ? { step } : {}),
    elementCount: snapshot.elementCount,
    capturedElements: snapshot.capturedElements.length,
    truncated: snapshot.truncated,
  }
}

export function boundAdaptiveExplorationArtifact(artifact: BrowserAdaptiveExplorationArtifact, maxBytes: number): void {
  const size = () => Buffer.byteLength(JSON.stringify(artifact, null, 2)) + 1
  if (size() <= maxBytes) return
  const evidence = artifact.result.accessibility
  if (evidence) {
    evidence.summary.truncated = true
    for (const scan of evidence.scans) {
      if (scan.accessibilityTree?.snapshot) {
        delete scan.accessibilityTree.snapshot
        scan.accessibilityTree.truncated = true
        scan.accessibilityTree.reason = "artifact_byte_budget"
      }
    }
    while (size() > maxBytes && evidence.focusHistory.length > 0) evidence.focusHistory.pop()
    while (size() > maxBytes) {
      const index = lastMatchingIndex(evidence.scans, (scan) => scan.findings.length === 0)
      if (index < 0) break
      evidence.scans.splice(index, 1)
    }
  }
  const retainedTransitions = new Set(artifact.result.findings.map((finding) => finding.transitionId))
  while (size() > maxBytes) {
    const index = lastMatchingIndex(artifact.result.transitions, (transition) => !retainedTransitions.has(transition.id))
    if (index < 0) break
    artifact.result.transitions.splice(index, 1)
    pruneUnreferencedAdaptiveStates(artifact)
  }
  while (size() > maxBytes && artifact.result.diagnostics.length > 0) artifact.result.diagnostics.pop()
  artifact.result.summary.states = artifact.result.states.length
  artifact.result.summary.transitions = artifact.result.transitions.length
  artifact.result.status = "incomplete"
  artifact.result.summary.budgetExhausted = "maxArtifactBytes"
  if (size() > maxBytes) throw new Error(`Adaptive browser exploration evidence cannot fit maxArtifactBytes=${artifact.contract.budgets.maxArtifactBytes}.`)
}

function pruneUnreferencedAdaptiveStates(artifact: BrowserAdaptiveExplorationArtifact): void {
  const retained = new Set<string>([
    artifact.result.states[0]?.digest ?? "",
    ...artifact.result.findings.flatMap((finding) => finding.stateDigest ? [finding.stateDigest] : []),
    ...artifact.result.transitions.flatMap((transition) => [transition.sourceDigest, transition.destinationDigest].filter((value): value is string => Boolean(value))),
  ])
  artifact.result.states = artifact.result.states.filter((state) => retained.has(state.digest))
}

function lastMatchingIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (predicate(items[index] as T)) return index
  return -1
}

interface BrowserScenarioInput {
  url?: string
  profile?: string
  captures?: string[]
  prePageScript?: string
  observers?: Array<Record<string, unknown>>
  steps?: Array<Record<string, unknown>>
  assertions?: Array<Record<string, unknown>>
  viewport?: string
  device?: string
  environment?: BrowserEnvironment
  locale?: string
  auth?: string
  authUserId?: string | number
  waitFor?: string
  duration?: string
  stepTimeout?: string
  timeout?: string
  schema?: string
  seed?: string
  actors?: BrowserMultiActorScenario["actors"]
  actions?: BrowserMultiActorScenario["actions"]
  barriers?: BrowserMultiActorScenario["barriers"]
  requestGates?: BrowserMultiActorScenario["requestGates"]
  transportFaults?: TransportFaultModel
}

export async function runBrowserScenarioCommand({
  artifactRoot,
  runtimeSpec,
  runPlaygroundCommand,
  server,
  spec,
}: {
  artifactRoot: string
  runtimeSpec: RuntimeCreateSpec
  runPlaygroundCommand?: (command: string, server: PlaygroundCliServer, options: { code: string } | { scriptPath: string }) => Promise<PlaygroundRunResponse>
  server: PlaygroundCliServer
  spec: ExecutionSpec
}): Promise<{ artifact: BrowserArtifact; output: string }> {
  const args = spec.args ?? []
  const scenario = await browserScenarioFromArgs(args)
  const scenarioTransportFaults = await browserScenarioTransportFaults(scenario, args)
  const requestedEnvironment = await browserScenarioEnvironment(scenario, args)
  const multiActorScenario = browserMultiActorScenario(scenario, args, requestedEnvironment)
  if (multiActorScenario) {
    if (scenarioTransportFaults) throw new Error("Multi-actor wordpress.browser-scenario does not support transport faults; browser fault schedules require one isolated browser context per scenario.")
    return runBrowserMultiActorScenarioCommand({ artifactRoot, scenario: multiActorScenario, runtimeSpec, runPlaygroundCommand, server })
  }
  const url = scenario.url?.trim() || argValue(args, "url")?.trim()
  if (!url) {
    throw new Error("wordpress.browser-scenario requires url=<path-or-url> or scenario-json.url")
  }

  const runPlan = await browserScenarioRunPlan(scenario, args, url, artifactRoot, requestedEnvironment)
  const startedAt = now()
  const artifactSession = new BrowserArtifactSession(artifactRoot, "files/browser", { source: "wordpress.browser-scenario", operation: "browser-scenario" })

  let probeResult: Awaited<ReturnType<typeof runBrowserProbeCommand>> | undefined
  let actionsResult: Awaited<ReturnType<typeof runBrowserActionsCommand>> | undefined
  let pendingError: Error | undefined
  let scenarioSession: PlaywrightBrowserEnvironmentSession | undefined
  let scenarioBrowser: Awaited<ReturnType<typeof launchChromiumBrowser>> | undefined
  let scenarioRouteTracker: ReturnType<typeof createBrowserPreviewRouteTracker> | undefined
  let installedTransportFaults: InstalledBrowserTransportFaults | undefined
  let transportFaultReport: BrowserTransportFaultReport | undefined

  try {
    if ((runPlan.probe && runPlan.actions) || scenarioTransportFaults) {
      const browser = scenarioBrowser = await launchChromiumBrowser()
      const resolved = await resolvePlaywrightBrowserEnvironment(browserEnvironmentCell(requestedEnvironment), browser)
      const unsupported = resolved.capabilities.filter(({ fidelity }) => fidelity === "unsupported").map(({ id }) => id)
      if (unsupported.length > 0) {
        throw new Error(`wordpress.browser-scenario browser environment is unsupported: ${unsupported.join(", ")}`)
      }
      const topology = browserPreviewTopology(args, runtimeSpec, server.serverUrl, server.previewProxyDiagnostics?.targetOrigin)
      const runtime = await createPlaywrightBrowserEnvironmentContext(browser, resolved, {
        contextOptions: {
          ...topology.contextOptions(),
          ...((runPlan.actions?.storageStateImport ?? runPlan.probe?.storageStateImport) ? { storageState: (runPlan.actions?.storageStateImport ?? runPlan.probe?.storageStateImport)?.storageState } : {}),
          ...(scenarioTransportFaults ? { serviceWorkers: "block" as const } : {}),
        },
      })
      const routeTracker = scenarioRouteTracker = createBrowserPreviewRouteTracker()
      if (browserPreviewNeedsContextRouting(topology.networkPolicy)) await routeBrowserPreviewContextNetwork(runtime.context, topology.networkPolicy, topology.origins.localProxyOrigin, routeTracker)
      if (scenarioTransportFaults) installedTransportFaults = await installBrowserTransportFaults(runtime.context, scenarioTransportFaults, { policy: browserPreviewTransportFaultPolicy(topology.networkPolicy, topology.origins.localProxyOrigin), serviceWorkersBlocked: true })
      scenarioSession = { browser, requested: requestedEnvironment, resolved, routeTracker, runtime }
    }

    if (runPlan.probe) {
      try {
        probeResult = await runBrowserProbeCommand({ artifactRoot, plan: runPlan.probe, runtimeSpec, runPlaygroundCommand, server, spec: { ...spec, command: "wordpress.browser-probe", args }, session: scenarioSession })
      } catch (error) {
        if (isBrowserCommandArtifactError(error) && error.artifact.artifactType === "probe") {
          probeResult = { artifact: error.artifact, output: "" }
        }
        pendingError = error instanceof Error ? error : new Error(String(error))
      }
    }

    if (!pendingError && runPlan.actions) {
      try {
        actionsResult = await runBrowserActionsCommand({ artifactRoot, plan: { ...runPlan.actions, reusePage: Boolean(scenarioSession && runPlan.probe) }, runtimeSpec, runPlaygroundCommand, server, spec: { ...spec, command: "wordpress.browser-actions", args }, session: scenarioSession })
      } catch (error) {
        if (isBrowserCommandArtifactError(error) && error.artifact.artifactType === "actions") {
          actionsResult = { artifact: error.artifact, output: "" }
        }
        pendingError = error instanceof Error ? error : new Error(String(error))
      }
    }
  } finally {
    if (installedTransportFaults) {
      await installedTransportFaults.dispose().then((report) => { transportFaultReport = report }).catch((error) => { pendingError ??= error instanceof Error ? error : new Error(String(error)) })
    }
    if (scenarioSession && scenarioBrowser && scenarioRouteTracker) {
      const activeSession = scenarioSession
      const activeBrowser = scenarioBrowser
      const cleanupBrowser = { close: async () => { await activeSession.runtime.close(); await activeBrowser.close() } }
      const routeErrors = await closeBrowserAndDrainPreviewRoutes(cleanupBrowser, scenarioRouteTracker)
      pendingError ??= routeErrors.find(browserPreviewCleanupErrorIsFatal)
    } else {
      await scenarioBrowser?.close().catch(() => undefined)
    }
  }

  const primaryArtifact = actionsResult?.artifact ?? probeResult?.artifact
  if (!primaryArtifact) {
    throw pendingError ?? new Error("wordpress.browser-scenario did not produce a browser artifact")
  }

  const finalUrl = primaryArtifact.summary.finalUrl
  const scenarioSummary = {
    schema: "wp-codebox/browser-scenario/v1",
    requestedUrl: primaryArtifact.requestedUrl,
    url: primaryArtifact.url,
    localPreviewOrigin: primaryArtifact.localPreviewOrigin,
    requestedPreviewOrigin: primaryArtifact.requestedPreviewOrigin,
    effectivePreviewOrigin: primaryArtifact.effectivePreviewOrigin,
    finalUrl,
    profile: runPlan.profile,
    capture: runPlan.capture,
    startedAt,
    finishedAt: now(),
    context: primaryArtifact.summary.context,
    auth: primaryArtifact.summary.auth,
    ...(transportFaultReport ? { transportFaults: browserTransportFaultSummary(transportFaultReport) } : {}),
    viewport: primaryArtifact.summary.viewport,
    files: {
      ...(probeResult ? { probeSummary: probeResult.artifact.files.summary } : {}),
      ...(actionsResult ? { actionSummary: actionsResult.artifact.files.summary } : {}),
      scenarioSummary: "files/browser/scenario-summary.json",
    },
    summary: {
      probe: probeResult ? probeResult.artifact.summary : undefined,
      actions: actionsResult ? actionsResult.artifact.summary : undefined,
      assertions: actionsResult?.artifact.summary.assertions ?? probeResult?.artifact.summary.assertions,
      auth: primaryArtifact.summary.auth,
    },
  }
  if (transportFaultReport) await artifactSession.writeJson("transportFaults", "transport-faults.json", transportFaultReport)
  await artifactSession.writeJson("summary", "scenario-summary.json", scenarioSummary)

  const artifact: BrowserArtifact = {
    ...primaryArtifact,
    artifactType: "scenario",
    files: {
      ...primaryArtifact.files,
      ...(transportFaultReport ? { transportFaults: "files/browser/transport-faults.json" } : {}),
      summary: "files/browser/scenario-summary.json",
    },
    summary: {
      ...primaryArtifact.summary,
      actions: actionsResult?.artifact.summary.actions ?? primaryArtifact.summary.actions,
      steps: actionsResult?.artifact.summary.steps ?? primaryArtifact.summary.steps,
      assertions: actionsResult?.artifact.summary.assertions ?? probeResult?.artifact.summary.assertions,
      context: primaryArtifact.summary.context,
      auth: primaryArtifact.summary.auth,
      finalUrl,
      ...(transportFaultReport ? { transportFaults: browserTransportFaultSummary(transportFaultReport) } : {}),
    },
  }

  if (pendingError) {
    throw new BrowserCommandArtifactError(`wordpress.browser-scenario failed: ${pendingError.message}`, artifact)
  }

  return browserCommandResult(artifact, {
      command: "wordpress.browser-scenario",
      requestedUrl: artifact.requestedUrl,
      finalUrl,
      files: artifact.files,
      summary: artifact.summary,
      scenario: scenarioSummary,
  })
}

async function browserScenarioTransportFaults(scenario: BrowserScenarioInput, args: string[]): Promise<TransportFaultModel | undefined> {
  if (scenario.transportFaults && argValue(args, "transport-faults-json")) throw new Error("wordpress.browser-scenario transport faults must be declared once, in scenario-json.transportFaults or transport-faults-json.")
  return scenario.transportFaults ? transportFaultModel(scenario.transportFaults) : transportFaultModelFromArg(args)
}

async function transportFaultModelFromArg(args: string[]): Promise<TransportFaultModel | undefined> {
  const raw = argValue(args, "transport-faults-json")
  if (!raw) return undefined
  const text = raw.startsWith("@") ? await readFile(resolveCommandPath(raw.slice(1)), "utf8") : raw
  const parsed = JSON.parse(text) as TransportFaultModel
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("transport-faults-json must be a JSON object")
  return transportFaultModel(parsed)
}

function browserTransportFaultSummary(report: BrowserTransportFaultReport): NonNullable<BrowserArtifact["summary"]["transportFaults"]> {
  return {
    seed: report.seed,
    adapter: report.adapter,
    fidelity: report.fidelity,
    matchedRequests: report.matchedRequests.length,
    consumedSequenceEntries: report.consumedSequenceEntries.length,
    unmatchedRules: report.unmatchedRules,
    artifact: "files/browser/transport-faults.json",
  }
}

async function browserScenarioFromArgs(args: string[]): Promise<BrowserScenarioInput> {
  const raw = argValue(args, "scenario-json")
  let scenario: BrowserScenarioInput = {}
  if (raw) {
    const text = raw.startsWith("@") ? await readFile(resolveCommandPath(raw.slice(1)), "utf8") : raw
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("wordpress.browser-scenario scenario-json must be a JSON object")
    }
    scenario = parsed as BrowserScenarioInput
  }
  return scenario
}

function browserMultiActorScenario(scenario: BrowserScenarioInput, args: string[], environment: BrowserEnvironment): (BrowserMultiActorScenario & { url: string; captures?: string[]; stepTimeoutMs?: number; environment: BrowserEnvironment; browserArgs: string[] }) | undefined {
  if (!scenario.actors) return undefined
  const url = scenario.url?.trim() || argValue(args, "url")?.trim()
  if (!url) throw new Error("Multi-actor wordpress.browser-scenario requires scenario-json.url or url=<path-or-url>")
  if (scenario.schema !== BROWSER_MULTI_ACTOR_SCENARIO_SCHEMA || !scenario.seed || !scenario.actions) throw new Error(`Multi-actor wordpress.browser-scenario requires schema=${BROWSER_MULTI_ACTOR_SCENARIO_SCHEMA}, seed, actors, and actions`)
  if (!Array.isArray(scenario.actors) || !Array.isArray(scenario.actions) || !scenario.actors.every((actor) => actor && typeof actor.name === "string" && typeof actor.userSession === "string") || !scenario.actions.every((action) => action && typeof action.id === "string" && typeof action.actor === "string" && validateBrowserInteractionScript([action.step]).valid)) {
    throw new Error("Multi-actor wordpress.browser-scenario requires named actors and valid browser interaction steps")
  }
  if (scenario.barriers && (!Array.isArray(scenario.barriers) || !scenario.barriers.every((barrier) => barrier && typeof barrier.name === "string" && Array.isArray(barrier.actors)))) throw new Error("Multi-actor browser scenario barriers must have a name and actor list")
  if (scenario.requestGates && (!Array.isArray(scenario.requestGates) || !scenario.requestGates.every((gate) => gate && typeof gate.name === "string" && typeof gate.actor === "string" && typeof gate.url === "string" && (gate.occurrence === undefined || (Number.isInteger(gate.occurrence) && gate.occurrence > 0))))) throw new Error("Multi-actor browser scenario request gates must have a name, actor, URL, and positive occurrence")
  if (scenario.prePageScript || argValue(args, "pre-page-script") || scenario.observers || scenario.auth || argValue(args, "auth") || argValue(args, "auth-user-id") || argValue(args, "storage-state")) throw new Error("Multi-actor wordpress.browser-scenario does not support pre-page scripts, observers, shared auth, or storage-state; each actor uses its declared user session.")
  const browserArgs = args.filter((arg) => /^(route-host|allow-host|navigate-host|block-host|record-external|preview-mode|network-policy)=/.test(arg))
  return { schema: scenario.schema, seed: scenario.seed, actors: scenario.actors, actions: scenario.actions, ...(scenario.barriers ? { barriers: scenario.barriers } : {}), ...(scenario.requestGates ? { requestGates: scenario.requestGates } : {}), ...(typeof scenario.timeout === "string" ? { timeoutMs: durationStringMs(scenario.timeout) } : {}), url, captures: browserScenarioCaptures(scenario, args), stepTimeoutMs: durationStringMs(scenario.stepTimeout ?? argValue(args, "step-timeout")) || BROWSER_STEP_DEFAULT_TIMEOUT_MS, environment, browserArgs }
}

function browserScenarioCaptures(scenario: BrowserScenarioInput, args: string[]): string[] {
  const raw = scenario.captures ?? commaListArg(args, "capture")
  const captures = Array.isArray(raw) ? raw.map(String).filter(Boolean) : []
  return captures.length > 0 ? captures : ["steps", "console", "errors", "html", "network", "screenshot", "dom-snapshot"]
}

async function browserScenarioRunPlan(scenario: BrowserScenarioInput, args: string[], url: string, artifactRoot: string, requestedEnvironment: BrowserEnvironment): Promise<BrowserRunPlan> {
  const captures = browserScenarioCaptures(scenario, args)
  const steps = await browserScenarioSteps(scenario, args)
  const assertions = browserScenarioAssertions(scenario)
  const actionSteps = [...steps, ...assertions]
  const requestedViewport = requestedEnvironment.viewport
  const prePageScript = scenario.prePageScript ?? browserScenarioObserverScript(scenario.observers) ?? argValue(args, "pre-page-script")
  const authRequest = browserScenarioAuthRequest(scenario.auth ?? argValue(args, "auth"), scenario.authUserId ?? argValue(args, "auth-user-id"))
  const shouldRunProbe = actionSteps.length === 0 || Boolean(prePageScript) || captures.some((capture) => capture === "performance" || capture === "memory")
  const shouldRunActions = actionSteps.length > 0 || Object.keys(requestedEnvironment).length > 0

  const plan: BrowserRunPlan = {
    profile: scenario.profile ?? "desktop-chrome",
    capture: captures,
  }

  if (shouldRunProbe) {
    plan.probe = {
      url,
      capture: new Set(browserScenarioProbeCaptures(captures, actionSteps.length > 0)),
      waitFor: scenario.waitFor ?? argValue(args, "wait-for") ?? "domcontentloaded",
      durationMs: durationStringMs(scenario.duration ?? argValue(args, "duration")),
      requestedViewport,
      requestedContext: {
        ...(requestedEnvironment.device ? { device: requestedEnvironment.device } : {}),
        ...(requestedEnvironment.locale ? { locale: requestedEnvironment.locale } : {}),
        ...(requestedEnvironment.timezone ? { timezone: requestedEnvironment.timezone } : {}),
        ...(requestedEnvironment.geolocation ? { geolocation: requestedEnvironment.geolocation } : {}),
        ...(requestedEnvironment.viewport ? { viewport: requestedEnvironment.viewport } : {}),
        ...(requestedEnvironment.userAgent ? { userAgent: requestedEnvironment.userAgent } : {}),
        ...(requestedEnvironment.permissions ? { permissions: requestedEnvironment.permissions } : {}),
      },
      prePageScript,
      authRequest,
      routeHostDrain: "required",
      failFast: false,
      stallTimeoutMs: 0,
      wallTimeoutMs: durationStringMs(scenario.timeout ?? argValue(args, "timeout")) || browserCommandLivenessPolicy().wallTimeoutMs,
      lifecycleSelectors: [],
      assertions: [],
      storageStateImport: await browserStorageStateImportFromArgs(args, "wordpress.browser-scenario", artifactRoot),
    }
  }

  if (shouldRunActions) {
    const validation = validateBrowserInteractionScript(actionSteps)
    if (!validation.valid) {
      throw new Error(`wordpress.browser-scenario steps/assertions are invalid: ${validation.issues.map((issue) => `[${issue.index}] ${issue.message}`).join("; ")}`)
    }
    plan.actions = {
      initialUrl: url,
      steps: validation.steps,
      capture: new Set(browserScenarioActionCaptures(captures)),
      stepTimeoutMs: durationStringMs(scenario.stepTimeout ?? argValue(args, "step-timeout")) || BROWSER_STEP_DEFAULT_TIMEOUT_MS,
      totalTimeoutMs: durationStringMs(scenario.timeout ?? argValue(args, "timeout")) || BROWSER_SCRIPT_DEFAULT_TIMEOUT_MS,
      networkSettleTimeoutMs: durationArg(args, "network-settle-timeout", browserCommandLivenessPolicy().networkSettleTimeoutMs),
      requestedViewport,
      requestedEnvironment,
      authRequest,
      storageStateImport: await browserStorageStateImportFromArgs(args, "wordpress.browser-scenario", artifactRoot),
      maxDomSnapshotElements: positiveIntegerArg(args, "max-dom-snapshot-elements", 160),
    }
  }

  return plan
}

async function browserScenarioEnvironment(scenario: BrowserScenarioInput, args: string[]): Promise<BrowserEnvironment> {
  const argumentEnvironment = await browserEnvironmentFromArgs(args)
  let profileEnvironment: BrowserEnvironment = {}
  if (scenario.profile) {
    const profile = BROWSER_PROBE_PROFILES[scenario.profile as keyof typeof BROWSER_PROBE_PROFILES]
    if (!profile) throw new Error(`wordpress.browser-scenario unknown profile: ${scenario.profile}. Supported profiles: ${Object.keys(BROWSER_PROBE_PROFILES).join(", ")}`)
    const profileViewport = profile.args.find((arg) => arg.startsWith("viewport="))?.slice("viewport=".length)
    const profileDevice = profile.args.find((arg) => arg.startsWith("device="))?.slice("device=".length)
    profileEnvironment = browserEnvironment({ ...(profileViewport ? { viewport: parseBrowserViewport(profileViewport, "viewport") } : {}), ...(profileDevice ? { device: profileDevice } : {}) })
  }
  return browserEnvironment({
    ...argumentEnvironment,
    ...profileEnvironment,
    ...(scenario.environment ?? {}),
    ...(scenario.device ? { device: scenario.device } : {}),
    ...(scenario.locale ? { locale: scenario.locale } : {}),
    ...(scenario.viewport ? { viewport: parseBrowserViewport(scenario.viewport, "viewport") } : {}),
  })
}

function browserScenarioProbeCaptures(captures: string[], actionsWillRun: boolean): string[] {
  const supported = new Set(["console", "errors", "html", "network", "performance", "memory", "screenshot"])
  const selected = captures.filter((capture) => supported.has(capture) && (!actionsWillRun || capture === "performance" || capture === "memory"))
  return selected.length > 0 ? selected : ["console", "errors", "html", "network", "screenshot"]
}

function browserScenarioActionCaptures(captures: string[]): string[] {
  const supported = new Set(["steps", "console", "errors", "html", "network", "screenshot", "dom-snapshot"])
  const selected = captures.filter((capture) => supported.has(capture))
  return selected.length > 0 ? selected : ["steps", "console", "errors", "html", "network", "screenshot", "dom-snapshot"]
}

async function browserScenarioSteps(scenario: BrowserScenarioInput, args: string[]): Promise<Array<Record<string, unknown>>> {
  const raw = scenario.steps ?? await parseJsonArrayArg(args, "steps-json")
  return (raw ?? []).map((step) => normalizeBrowserScenarioStep(step))
}

function browserScenarioAssertions(scenario: BrowserScenarioInput): Array<Record<string, unknown>> {
  return (scenario.assertions ?? []).map((assertion) => normalizeBrowserScenarioAssertion(assertion))
}

function normalizeBrowserScenarioStep(step: Record<string, unknown>): Record<string, unknown> {
  const type = typeof step.type === "string" ? step.type : undefined
  const kind = typeof step.kind === "string" ? step.kind : type
  if (kind === "wait" && typeof step.ms === "number") {
    return { kind: "waitFor", waitFor: "duration", duration: `${step.ms}ms` }
  }
  if (kind === "scrollTo" && typeof step.selector === "string") {
    return { kind: "evaluate", expression: `document.querySelector(${JSON.stringify(step.selector)})?.scrollIntoView({ block: "center", inline: "center" })` }
  }
  if (kind === "wait") {
    return { ...step, kind: "waitFor" }
  }
  const { type: _type, ...rest } = step
  return { ...rest, kind }
}

function normalizeBrowserScenarioAssertion(assertion: Record<string, unknown>): Record<string, unknown> {
  if (assertion.type === "selectorVisible" && typeof assertion.selector === "string") {
    return { kind: "expect", selector: assertion.selector, state: "visible", ...(typeof assertion.withinMs === "number" ? { timeout: `${assertion.withinMs}ms` } : {}) }
  }
  if (assertion.type === "noPageErrors") {
    return { kind: "evaluate", expression: "window.__wpCodeboxBrowserErrors?.length ?? 0", assert: 0 }
  }
  if (typeof assertion.type === "string") {
    const { type: _type, ...rest } = assertion
    return { ...rest, kind: assertion.type }
  }
  return assertion
}

async function parseJsonArrayArg(args: string[], name: string): Promise<Array<Record<string, unknown>> | undefined> {
  const raw = argValue(args, name)
  if (!raw) return undefined
  const sourcePath = raw.startsWith("@") ? resolveCommandPath(raw.slice(1)) : undefined
  let text = raw
  if (sourcePath) {
    try {
      text = await readFile(sourcePath, "utf8")
    } catch (error) {
      throw new Error(`wordpress.browser-scenario ${name} could not read ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`wordpress.browser-scenario ${name} must be valid JSON${sourcePath ? ` from ${sourcePath}` : ""}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`wordpress.browser-scenario ${name} must be a JSON array`)
  }
  return parsed as Array<Record<string, unknown>>
}

function parseBrowserViewport(raw: string, name: string): { width: number; height: number } {
  const match = raw.trim().match(/^(\d+)x(\d+)$/i)
  if (!match) {
    throw new Error(`${name} must use <width>x<height>, for example 390x844: ${raw}`)
  }
  const width = Number.parseInt(match[1] ?? "", 10)
  const height = Number.parseInt(match[2] ?? "", 10)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`${name} width and height must be positive integers: ${raw}`)
  }
  return { width, height }
}

function browserScenarioAuthRequest(auth: string | undefined, authUserId: string | number | undefined): { userId: number } | undefined {
  if (!auth) {
    return undefined
  }
  if (auth !== "wordpress-admin") {
    throw new Error(`Browser auth supports wordpress-admin: ${auth}`)
  }
  const parsedUserId = typeof authUserId === "number" ? authUserId : Number.parseInt(authUserId ?? "1", 10)
  return { userId: Number.isFinite(parsedUserId) && parsedUserId > 0 ? parsedUserId : 1 }
}

function browserScenarioObserverScript(observers: Array<Record<string, unknown>> | undefined): string | undefined {
  if (!observers || observers.length === 0) {
    return undefined
  }
  return `window.__wpCodeboxBrowserScenarioObservers = ${JSON.stringify(observers)}; window.__wpCodeboxBrowserErrors = []; window.addEventListener("error", (event) => window.__wpCodeboxBrowserErrors.push({ message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno }));`
}
