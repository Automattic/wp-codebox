import { copyFile, readdir } from "node:fs/promises"
import { join as nodePathJoin } from "node:path"
import { BROWSER_PROBE_BROWSER_VALUES, BROWSER_PROBE_CAPTURE_VALUES, BROWSER_PROBE_CHROMIUM_PROFILE_IDS, BROWSER_PROBE_PROFILES, BROWSER_PROBE_THROTTLE_PROFILE_IDS, browserEnvironment, browserGeolocation, redactError, type BrowserGeolocationPermissionState, type BrowserProbeProfileDefinition, type ExecutionSpec, type RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import { BrowserArtifactSession } from "./browser-artifact-session.js"
import { BrowserCommandArtifactError } from "./browser-command-artifact-error.js"
import type { BrowserArtifactFiles, BrowserProbeArtifact, BrowserProbeAuthSummary, BrowserProbeCapabilityDiagnostics, BrowserProbeCheckpointRecord, BrowserProbeContextDetails, BrowserProbeErrorRecord, BrowserProbeLifecycleArtifact, BrowserProbeMemoryArtifact, BrowserProbeNetworkRecord, BrowserProbePerformanceArtifact, BrowserProbeScriptMetadata, BrowserProbeViewport, BrowserProbeWebSocketRecord, BrowserWordPressDiagnosticsSummary } from "./browser-artifacts.js"
import { attachBrowserCaptureListeners, chromiumBrowserMetadata, launchChromiumBrowser, settleBrowserNetworkTasks } from "./browser-capture-session.js"
import { browserCommandLivenessPolicy, isBrowserCommandLivenessError, withBrowserCommandLiveness } from "./browser-liveness.js"
import { browserProbeLifecycleArtifact, browserProbeLifecycleInitScript, collectBrowserProbeLifecycle } from "./browser-lifecycle.js"
import { browserProbeBenchMetrics, serializeBrowserError } from "./browser-metrics.js"
import { BROWSER_CPU_PROFILE_CAPTURE, BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US, browserCpuProfileAssertionsNeedProfile, browserCpuProfileIntervalArg, browserCpuProfileMetrics, startBrowserCpuProfiler, writeBrowserCpuProfileArtifacts, type BrowserCpuProfile, type BrowserCpuProfileMark, type BrowserCpuProfiler, type BrowserCpuProfileSummary } from "./browser-cpu-profile.js"
import { browserPreviewCleanupErrorIsFatal, browserPreviewNetworkPolicyIsActive, browserPreviewNetworkPolicySummary, browserPreviewNeedsContextRouting, browserPreviewReadinessError, browserPreviewSecureContextError, closeBrowserAndDrainPreviewRoutes, createBrowserPreviewRouteTracker, drainBrowserPreviewRouteTracker, routeBrowserPreviewContextNetwork, routeBrowserPreviewPageNetwork } from "./browser-preview-routing.js"
import { BROWSER_PROBE_PERFORMANCE_INIT_SCRIPT, BROWSER_PROBE_STATE_INIT_SCRIPT, browserProbeAssertionsFromArgs, browserProbeCheckpoint, browserProbeMemoryArtifact, browserProbePendingCheckpoints, browserProbePerformanceArtifact, browserProbeViewport, executeBrowserProbeAssertions, navigateBrowserProbe } from "./browser-probe.js"
import { argValue, commaListArg, durationArg, strictBooleanArg, viewportArg } from "./commands.js"
import type { PlaygroundRunResponse } from "./playground-command-errors.js"
import type { PlaygroundCliServer } from "./preview-server.js"
import { assertBrowserSiteTargetAuth, browserSiteTargetEvidence, browserSiteTargetTopology, resolveBrowserSiteTarget, type BrowserSiteTarget } from "./browser-site-target.js"
import { browserAuthRequest, browserProbeWaterfallArtifact, browserProbeWebSocketArtifact, browserRedirectDiagnosticsArtifact, browserRequestCoverageArtifact, browserStorageStateAuthSummary, browserStorageStateImportFromArgs, createBrowserProbeProgressTracker, fileSha256, installWordPressAdminAuthCookies, installWordPressLoginSession, browserWordPressLoginRequest, now, sha256, withBrowserProbeLiveness, normalizeBrowserProbeScriptCheckpoint, type BrowserCommandProgressEvent, type BrowserProbeScriptCheckpoint, type BrowserStorageStateImport, type BrowserWordPressLoginRequest } from "./browser-probe-support.js"
import { BrowserProbeSessionResultBuilder, browserProbeCaptureSelection } from "./browser-probe-session-result-builder.js"
import { browserEnvironmentCell, createPlaywrightBrowserEnvironmentContext, resolvePlaywrightBrowserEnvironment, type PlaywrightBrowserEnvironmentRuntime, type PlaywrightBrowserEnvironmentSession } from "./browser-environment-matrix.js"

const BROWSER_PROBE_PROFILE_OVERRIDES = new Set(["browser", "device", "geolocation-accuracy", "geolocation-latitude", "geolocation-longitude", "geolocation-permission", "locale", "permissions", "throttle", "timezone", "user-agent", "viewport"])

export interface BrowserProbeRunPlan {
  url: string
  capture: Set<string>
  waitFor: string
  durationMs: number
  requestedViewport?: { width: number; height: number }
  throttleProfile?: BrowserProbeThrottleProfileDefinition
  requestedContext: BrowserProbeContextDetails["requested"]
  prePageScript?: string
  script?: string
  authRequest?: { userId: number }
  loginRequest?: BrowserWordPressLoginRequest
  storageStateImport?: BrowserStorageStateImport
  routeHostDrain: "required" | "advisory"
  failFast: boolean
  stallTimeoutMs: number
  wallTimeoutMs: number
  lifecycleSelectors: string[]
  assertions: ReturnType<typeof browserProbeAssertionsFromArgs>
  /** Sampling interval in microseconds used when capture includes cpu-profile. */
  cpuProfileIntervalUs?: number
  diagnosticProviders?: BrowserProbeDiagnosticProvider[]
}

export interface BrowserProbeDiagnosticProvider {
  id: string
  setup(input: BrowserProbeDiagnosticSetupInput & { page: import("playwright").Page; cookieUrls: string[] }): Promise<unknown>
  collect(input: BrowserProbeDiagnosticCollectInput): Promise<BrowserProbeCollectedDiagnostic | undefined>
}

export interface BrowserProbeDiagnosticSetupInput {
  command: string
  runPlaygroundCommand?: (command: string, server: PlaygroundCliServer, options: { code: string } | { scriptPath: string }) => Promise<PlaygroundRunResponse>
  server: PlaygroundCliServer
}

export interface BrowserProbeDiagnosticCollectInput extends BrowserProbeDiagnosticSetupInput {
  artifactPath: string
  network: BrowserProbeNetworkRecord[]
  setupResult: unknown
}

export interface BrowserProbeCollectedDiagnostic {
  key: keyof BrowserArtifactFiles
  fileName: string
  artifact: unknown
  summary: unknown
}

interface BrowserProbeThrottleProfileDefinition {
  id: string
  cpuSlowdownRate: number
  network: {
    offline: boolean
    latencyMs: number
    downloadThroughputBytesPerSecond: number
    uploadThroughputBytesPerSecond: number
  }
}

const BROWSER_PROBE_THROTTLE_PROFILES: Record<string, BrowserProbeThrottleProfileDefinition> = {
  "low-end-mobile-slow-4g": {
    id: "low-end-mobile-slow-4g",
    cpuSlowdownRate: 4,
    network: {
      offline: false,
      latencyMs: 150,
      downloadThroughputBytesPerSecond: 1_600_000 / 8,
      uploadThroughputBytesPerSecond: 750_000 / 8,
    },
  },
}

export async function runBrowserProbeCommand({
  abortSignal,
  artifactRoot,
  command = "wordpress.browser-probe",
  plan,
  runtimeSpec,
  runPlaygroundCommand,
  server,
  target,
  spec,
  onProgress,
  diagnosticProviders,
  session,
  acquireBrowser,
  browserFilesDirectory = "files/browser",
}: {
  abortSignal?: AbortSignal
  artifactRoot: string
  command?: string
  plan?: BrowserProbeRunPlan
  runtimeSpec?: RuntimeCreateSpec
  runPlaygroundCommand?: (command: string, server: PlaygroundCliServer, options: { code: string } | { scriptPath: string }) => Promise<PlaygroundRunResponse>
  server?: PlaygroundCliServer
  /** Site the browser drives. Defaults to the Playground target derived from server. */
  target?: BrowserSiteTarget
  spec: ExecutionSpec
  onProgress?: (event: BrowserCommandProgressEvent) => void
  diagnosticProviders?: BrowserProbeDiagnosticProvider[]
  session?: PlaywrightBrowserEnvironmentSession
  acquireBrowser?: () => Promise<import("playwright").Browser>
  browserFilesDirectory?: string
}): Promise<{ artifact: BrowserProbeArtifact; artifacts?: BrowserProbeArtifact[]; output: string }> {
  if (plan) {
    return runSingleBrowserProbeCommand({ abortSignal, artifactRoot, command, plan, runtimeSpec, runPlaygroundCommand, server, target, spec, browserFilesDirectory, onProgress, diagnosticProviders, session, acquireBrowser })
  }

  const profileIds = browserProbeProfileIds(spec.args ?? [])
  if (profileIds.length === 0) {
    const profileId = argValue(spec.args ?? [], "profile")?.trim()
    if (profileId) {
      const profile = browserProbeProfile(profileId)
      return runSingleBrowserProbeCommand({
        abortSignal,
        artifactRoot,
        command,
        runtimeSpec,
        runPlaygroundCommand,
        server,
        target,
        spec: { ...spec, args: browserProbeProfileArgs(spec.args ?? [], profile) },
        browserFilesDirectory,
        acquireBrowser,
        profileId: profile.id,
        onProgress,
        diagnosticProviders,
      })
    }
    return runSingleBrowserProbeCommand({ abortSignal, artifactRoot, command, runtimeSpec, runPlaygroundCommand, server, target, spec, browserFilesDirectory, onProgress, diagnosticProviders, acquireBrowser })
  }

  const profiles = profileIds.map((profileId) => browserProbeProfile(profileId))
  const artifacts: BrowserProbeArtifact[] = []
  const outputs: unknown[] = []
  for (const profile of profiles) {
    const result = await runSingleBrowserProbeCommand({
      abortSignal,
      artifactRoot,
      command,
      runtimeSpec,
      runPlaygroundCommand,
      server,
      target,
      spec: {
        ...spec,
        args: browserProbeProfileArgs(spec.args ?? [], profile),
      },
      browserFilesDirectory: `${browserFilesDirectory}/${profile.id}`,
      acquireBrowser,
      profileId: profile.id,
      onProgress,
      diagnosticProviders,
    })
    artifacts.push(result.artifact)
    outputs.push(JSON.parse(result.output))
  }

  const artifact = artifacts[0]
  if (!artifact) {
    throw new Error("wordpress.browser-probe profiles requires at least one profile")
  }

  return {
    artifact,
    artifacts,
    output: `${JSON.stringify({
      command,
      schema: "wp-codebox/browser-probe-profile-matrix/v1",
      profiles: outputs,
    }, null, 2)}\n`,
  }
}

export async function runSingleBrowserProbeCommand({
  abortSignal,
  artifactRoot,
  command,
  plan,
  runtimeSpec,
  runPlaygroundCommand,
  server,
  target,
  spec,
  browserFilesDirectory,
  profileId,
  onProgress,
  diagnosticProviders,
  session,
  acquireBrowser,
}: {
  abortSignal?: AbortSignal
  artifactRoot: string
  command: string
  plan?: BrowserProbeRunPlan
  runtimeSpec?: RuntimeCreateSpec
  runPlaygroundCommand?: (command: string, server: PlaygroundCliServer, options: { code: string } | { scriptPath: string }) => Promise<PlaygroundRunResponse>
  server?: PlaygroundCliServer
  /** Site the browser drives. Defaults to the Playground target derived from server. */
  target?: BrowserSiteTarget
  spec: ExecutionSpec
  browserFilesDirectory: string
  profileId?: string
  onProgress?: (event: BrowserCommandProgressEvent) => void
  diagnosticProviders?: BrowserProbeDiagnosticProvider[]
  session?: PlaywrightBrowserEnvironmentSession
  acquireBrowser?: () => Promise<import("playwright").Browser>
}): Promise<{ artifact: BrowserProbeArtifact; output: string }> {
  const args = spec.args ?? []
  const runPlan = plan ?? await browserProbeRunPlanFromArgs(args, profileId, artifactRoot)
  if (!runPlan.url) {
    throw new Error("wordpress.browser-probe requires url=<path-or-url>")
  }

  const capture = runPlan.capture

  for (const item of capture) {
    if (!(BROWSER_PROBE_CAPTURE_VALUES as readonly string[]).includes(item)) {
      throw new Error(`wordpress.browser-probe capture supports ${BROWSER_PROBE_CAPTURE_VALUES.join(", ")}: ${item}`)
    }
  }

  const waitFor = runPlan.waitFor
  const durationMs = runPlan.durationMs
  const requestedViewport = runPlan.requestedViewport
  const throttleProfile = runPlan.throttleProfile
  const requestedContext = runPlan.requestedContext
  const prePageScript = runPlan.prePageScript
  const script = runPlan.script
  const authRequest = runPlan.authRequest
  const storageStateImport = runPlan.storageStateImport
  if (authRequest && storageStateImport) {
    throw new Error(`${command} supports one browser authentication source at a time: use auth=wordpress-admin or storage-state, not both`)
  }
  const loginRequest = runPlan.loginRequest
  if (loginRequest && (authRequest || storageStateImport)) {
    throw new Error(`${command} supports one browser authentication source at a time: use auth=wordpress-login or storage-state, not both`)
  }
  const siteTarget = resolveBrowserSiteTarget(command, target, server, runPlaygroundCommand)
  assertBrowserSiteTargetAuth(command, siteTarget, authRequest ? "wordpress-admin" : loginRequest ? "wordpress-login" : storageStateImport ? "storage-state" : undefined)
  const sitePhp = siteTarget.php
  const failFast = runPlan.failFast
  const stallTimeoutMs = runPlan.stallTimeoutMs
  const wallTimeoutMs = runPlan.wallTimeoutMs
  const livenessPolicy = browserCommandLivenessPolicy({ wallTimeoutMs, idleTimeoutMs: stallTimeoutMs })
  // Diagnostic providers run external playground commands (e.g. browser-diagnostics-setup) that
  // can wedge under runtime contention. Bound them with the same wall budget as navigation so a
  // stuck provider fails fast with a clear error instead of riding the recipe-level timeout.
  const diagnosticsTimeoutMs = wallTimeoutMs > 0 ? wallTimeoutMs : livenessPolicy.idleTimeoutMs
  const lifecycleSelectors = runPlan.lifecycleSelectors
  const assertions = runPlan.assertions
  // Diagnostic providers run PHP inside the site, so they only apply to targets with a PHP capability.
  const activeDiagnosticProviders = sitePhp ? runPlan.diagnosticProviders ?? diagnosticProviders ?? [] : []
  const captureSelection = browserProbeCaptureSelection(capture, assertions)
  const prePageScriptMetadata = prePageScript ? browserProbeScriptMetadata(prePageScript) : undefined
  const topology = browserSiteTargetTopology(siteTarget, args, runtimeSpec)
  const { preview, networkPolicy } = topology
  const routeTracker = session?.routeTracker ?? createBrowserPreviewRouteTracker()
  const targetUrl = topology.resolveUrl(runPlan.url)
  const artifactSession = new BrowserArtifactSession(artifactRoot, browserFilesDirectory, { source: command, operation: "browser-probe" })

  const consoleMessages: Record<string, unknown>[] = []
  const policyBlockedUrls = new Set<string>()
  const errors: BrowserProbeErrorRecord[] = []
  const network: BrowserProbeNetworkRecord[] = []
  const webSockets: BrowserProbeWebSocketRecord[] = []
  const networkTasks: Array<Promise<void>> = []
  const checkpoints: BrowserProbeCheckpointRecord[] = []
  const screenshotPath = artifactSession.absolutePath("screenshot.png")
  // Playwright writes the recording itself and only finalizes it once the context
  // closes, so the recording is staged in its own directory and adopted as a named
  // artifact afterwards.
  const videoSourceDirectory = artifactSession.absolutePath("video-source")
  const startedAt = now()
  const startedAtMs = Date.now()
  const progress = createBrowserProbeProgressTracker(startedAt, stallTimeoutMs)
  const { devices } = await import("playwright")
  if (requestedContext.browser && !(BROWSER_PROBE_BROWSER_VALUES as readonly string[]).includes(requestedContext.browser)) {
    throw new Error(`wordpress.browser-probe browser=${requestedContext.browser} is unsupported by this runner; supported browsers: ${BROWSER_PROBE_BROWSER_VALUES.join(", ")}.`)
  }
  const deviceProfile = requestedContext.device ? devices[requestedContext.device] : undefined
  if (requestedContext.device && !deviceProfile) {
    throw new Error(`wordpress.browser-probe unknown Playwright device profile: ${requestedContext.device}`)
  }
  const browser = session?.browser ?? await (acquireBrowser ?? launchChromiumBrowser)()
  const browserMetadata = chromiumBrowserMetadata(browser)
  let finalUrl = targetUrl
  let windowLocationOrigin: string | undefined
  let htmlSha256: string | undefined
  let screenshotSha256: string | undefined
  let viewport: BrowserProbeViewport | null = null
  let scriptResult: unknown
  let lifecycleArtifact: BrowserProbeLifecycleArtifact | undefined
  let memoryArtifact: BrowserProbeMemoryArtifact | undefined
  let performanceArtifact: BrowserProbePerformanceArtifact | undefined
  let page: import("playwright").Page | null = null
  let context: import("playwright").BrowserContext | null = null
  let contextDetails: BrowserProbeContextDetails | undefined
  let cpuProfiler: BrowserCpuProfiler | undefined
  let cpuProfile: { profile: BrowserCpuProfile; summary: BrowserCpuProfileSummary } | undefined
  const cpuProfileMarks: BrowserCpuProfileMark[] = []
  const stopCpuProfile = async () => {
    if (cpuProfiler) cpuProfile = await cpuProfiler.stop(checkpoints.length > 0 ? checkpoints : cpuProfileMarks)
  }
  let authSummary: BrowserProbeAuthSummary | undefined
  let capabilityDiagnostics: BrowserProbeCapabilityDiagnostics | undefined
  let environmentRuntime: PlaywrightBrowserEnvironmentRuntime | undefined
  let videoHandle: import("playwright").Video | null = null
  let videoCaptured = false
  let assertionResults: import("./browser-artifacts.js").BrowserStepAssertion[] = []
  let pendingError: Error | undefined
  let artifact: BrowserProbeArtifact | undefined
  let output: string | undefined
  const diagnosticSetupResults = new Map<string, unknown>()
  const abortHandler = () => {
    pendingError = pendingError ?? new Error("Browser command aborted during runtime cleanup")
    void page?.close().catch(() => undefined)
    void context?.close().catch(() => undefined)
  }
  abortSignal?.addEventListener("abort", abortHandler, { once: true })

  try {
    if (abortSignal?.aborted) {
      abortHandler()
      throw pendingError
    }
    const contextPermissions = browserProbeContextPermissions(requestedContext)
    if (session) {
      environmentRuntime = session.runtime
    } else {
      const environment = browserEnvironment({
        ...(requestedContext.device ? { device: requestedContext.device } : {}),
        ...(requestedViewport ? { viewport: requestedViewport } : {}),
        ...(requestedContext.locale ? { locale: requestedContext.locale } : {}),
        ...(requestedContext.timezone ? { timezone: requestedContext.timezone } : {}),
        ...(requestedContext.userAgent ? { userAgent: requestedContext.userAgent } : {}),
        ...(contextPermissions.length > 0 ? { permissions: contextPermissions } : {}),
        ...(requestedContext.geolocation ? { geolocation: requestedContext.geolocation } : {}),
      })
      const resolved = await resolvePlaywrightBrowserEnvironment(browserEnvironmentCell(environment), browser)
      const unsupported = resolved.capabilities.filter(({ fidelity }) => fidelity === "unsupported").map(({ id }) => id)
      if (unsupported.length > 0) throw new Error(`${command} browser environment is unsupported: ${unsupported.join(", ")}`)
      environmentRuntime = await createPlaywrightBrowserEnvironmentContext(browser, resolved, { contextOptions: { ...topology.contextOptions(), ...(storageStateImport ? { storageState: storageStateImport.storageState } : {}), ...(capture.has("video") ? { recordVideo: { dir: videoSourceDirectory } } : {}) } })
    }
    context = environmentRuntime.context
    abortSignal?.throwIfAborted()
    if (context && browserPreviewNeedsContextRouting(networkPolicy) && !session) {
      await routeBrowserPreviewContextNetwork(context, networkPolicy, topology.origins.localProxyOrigin, routeTracker)
    }
    page = environmentRuntime.page
    if (capture.has("video")) videoHandle = page.video()
    if (onProgress) {
      await page.exposeFunction("__wpCodeboxProbeCheckpointEvent", (checkpoint: unknown) => {
        const normalized = normalizeBrowserProbeScriptCheckpoint(checkpoint)
        if (!normalized) {
          return
        }
        progress.mark("checkpoint", normalized.timestamp, normalized)
        onProgress({ command, phase: "checkpoint", checkpoint: normalized, progress: progress.summary() })
      })
    }
    if (storageStateImport) {
      authSummary = browserStorageStateAuthSummary(storageStateImport.summary)
    }
    if (authRequest && sitePhp) {
      authSummary = await installWordPressAdminAuthCookies({ command, cookieUrls: topology.authCookieUrls([targetUrl]), page, runPlaygroundCommand: sitePhp.runPlaygroundCommand, runtimeSpec, server: sitePhp.server, userId: authRequest.userId })
    }
    if (loginRequest) {
      authSummary = await installWordPressLoginSession({ command, environment: spec.environment, page, request: loginRequest, siteUrl: preview.effectiveOrigin })
    }
    if (throttleProfile) {
      await applyBrowserProbeThrottleProfile(page, throttleProfile)
    }
    if (!context && browserPreviewNeedsContextRouting(networkPolicy)) {
      await routeBrowserPreviewPageNetwork(page, networkPolicy, topology.origins.localProxyOrigin, routeTracker)
    }
    await page.addInitScript(BROWSER_PROBE_STATE_INIT_SCRIPT)
    if (lifecycleSelectors.length > 0) {
      await page.addInitScript(browserProbeLifecycleInitScript(lifecycleSelectors))
    }
    if (captureSelection.metrics) {
      await page.addInitScript(BROWSER_PROBE_PERFORMANCE_INIT_SCRIPT)
    }
    if (prePageScript) {
      await page.addInitScript(prePageScript)
    }
    for (const provider of activeDiagnosticProviders) {
      if (!sitePhp) break
      const setupResult = await runBoundedBrowserDiagnostic({
        command,
        phase: `diagnostics-setup:${provider.id}`,
        operation: provider.setup({ command, runPlaygroundCommand: sitePhp.runPlaygroundCommand, server: sitePhp.server, page, cookieUrls: [...new Set([...topology.authCookieUrls([targetUrl]), new URL(preview.effectiveOrigin).origin + "/"])] }),
        timeoutMs: diagnosticsTimeoutMs,
        onError: (error) => errors.push(serializeBrowserError("probe-error", error)),
      })
      if (setupResult.ok) {
        diagnosticSetupResults.set(provider.id, setupResult.value)
      }
    }
    viewport = await browserProbeViewport(page)
    capabilityDiagnostics = await browserProbeCapabilityDiagnostics(page, viewport, requestedContext.geolocation)
    contextDetails = await browserProbeContextDetails(page, requestedContext, viewport, contextPermissions, capabilityDiagnostics)
    attachBrowserCaptureListeners({
      captureConsole: captureSelection.console,
      policyBlockedRequests: routeTracker.policyBlockedRequests,
      policyBlockedUrls,
      captureErrors: captureSelection.errors,
      captureNetwork: true,
      captureWebSocket: capture.has("websocket"),
      consoleMessages,
      errors,
      network,
      networkTasks,
      onConsole: () => progress.mark("console"),
      onNetwork: () => progress.mark("network"),
      onPageError: () => progress.mark("pageerror"),
      onWebSocket: () => progress.mark("websocket"),
      page,
      webSockets,
    })

    const previewReadinessError = browserPreviewReadinessError(preview)
    if (previewReadinessError) {
      throw previewReadinessError
    }

    if (capture.has(BROWSER_CPU_PROFILE_CAPTURE)) {
      cpuProfiler = await startBrowserCpuProfiler(page, runPlan.cpuProfileIntervalUs ?? BROWSER_CPU_PROFILE_DEFAULT_INTERVAL_US)
    }
    await withBrowserProbeLiveness(page, progress, failFast, navigateBrowserProbe(page, targetUrl, waitFor, durationMs, wallTimeoutMs), livenessPolicy, "navigation")
    progress.mark("navigation")
    cpuProfileMarks.push({ name: "after-navigation", timestamp: now() })
    const browserLocation = await page.evaluate(() => ({ origin: window.location.origin, secureContext: window.isSecureContext })).catch(() => undefined)
    windowLocationOrigin = browserLocation?.origin
    preview.secureContext = browserLocation?.secureContext
    const secureContextError = browserPreviewSecureContextError(preview)
    if (secureContextError) {
      throw secureContextError
    }
    if (captureSelection.metrics) {
      checkpoints.push(await browserProbeCheckpoint(page, "after-navigation"))
    }
    if (script) {
      scriptResult = await withBrowserProbeLiveness(page, progress, failFast, page.evaluate(async (source) => {
        const run = new Function(`return (async () => {\n${source}\n})()`)
        return run()
      }, script), livenessPolicy, "script")
      progress.mark("script")
      cpuProfileMarks.push({ name: "after-script", timestamp: now() })
      if (captureSelection.metrics) {
        const pendingCheckpoints = await browserProbePendingCheckpoints(page)
        if (pendingCheckpoints.length > 0) {
          progress.mark("checkpoint")
        }
        checkpoints.push(...pendingCheckpoints)
        checkpoints.push(await browserProbeCheckpoint(page, "after-script"))
      }
    }
    if (durationMs > 0 && waitFor !== "duration") {
      await withBrowserProbeLiveness(page, progress, failFast, page.waitForTimeout(durationMs), livenessPolicy, "duration")
      progress.mark("duration")
      cpuProfileMarks.push({ name: "after-duration", timestamp: now() })
      if (captureSelection.metrics) {
        checkpoints.push(await browserProbeCheckpoint(page, "after-duration"))
      }
    }
    if (assertions.length > 0) {
      await settleBrowserNetworkTasks(networkTasks, livenessPolicy.networkSettleTimeoutMs)
      // A cpuProfile.* budget needs the finished profile, so the profiler stops before those assertions run.
      if (browserCpuProfileAssertionsNeedProfile(assertions)) {
        await stopCpuProfile()
      }
      const assertionMetrics = {
        ...(captureSelection.metrics ? browserProbeBenchMetrics(browserProbeMemoryArtifact(checkpoints), browserProbePerformanceArtifact(checkpoints)) : {}),
        ...browserCpuProfileMetrics(cpuProfile?.summary),
      }
      assertionResults = await executeBrowserProbeAssertions(page, assertions, consoleMessages, errors, network, assertionMetrics, policyBlockedUrls)
      if (captureSelection.metrics) {
        checkpoints.push(await browserProbeCheckpoint(page, "after-assertions"))
      }
      const fatalFailures = assertionResults.filter((assertion) => !assertion.passed && !assertion.advisory)
      if (fatalFailures.length > 0) {
        pendingError = new Error(`wordpress.browser-probe assertion failed: ${fatalFailures.map((assertion) => assertion.assertion).join(", ")}`)
      }
    }
    await stopCpuProfile()
    finalUrl = page.url()
  } catch (error) {
    const livenessError = isBrowserCommandLivenessError(error)
    pendingError = redactError(error, { redactAllUrlQueryValues: true, redactUrlHash: true, redactQueryAssignments: true })
    if (livenessError) {
      await page?.close().catch(() => undefined)
      page = null
    }
    progress.fail("probe-error", pendingError)
    errors.push(serializeBrowserError("probe-error", error))
  } finally {
    if (abortSignal?.aborted) {
      pendingError ??= new Error("Browser command aborted during runtime cleanup")
      progress.fail("probe-error", pendingError)
    }
    if (page) {
      try {
        finalUrl = page.url()
      } catch (error) {
        errors.push(serializeBrowserError("probe-error", error))
      }
      windowLocationOrigin = windowLocationOrigin ?? await page.evaluate(() => window.location.origin).catch(() => undefined)
      try {
        await stopCpuProfile()
      } catch (error) {
        errors.push(serializeBrowserError("probe-error", error))
      }
      if (captureSelection.metrics) {
        try {
          checkpoints.push(await browserProbeCheckpoint(page, "final"))
          if (capture.has("memory")) {
            memoryArtifact = browserProbeMemoryArtifact(checkpoints)
          }
          if (capture.has("performance")) {
            performanceArtifact = browserProbePerformanceArtifact(checkpoints, { consoleMessages, errors, network, startedAt })
          }
        } catch (error) {
          pendingError ??= redactError(error, { redactAllUrlQueryValues: true, redactUrlHash: true, redactQueryAssignments: true })
          errors.push(serializeBrowserError("probe-error", error))
        }
      }
      try {
        const lifecycle = lifecycleSelectors.length > 0 ? await collectBrowserProbeLifecycle(page) : undefined
        if (lifecycle) {
          lifecycleArtifact = browserProbeLifecycleArtifact(lifecycle)
        }
      } catch (error) {
        pendingError ??= redactError(error, { redactAllUrlQueryValues: true, redactUrlHash: true, redactQueryAssignments: true })
        errors.push(serializeBrowserError("probe-error", error))
      }

      if (capture.has("html")) {
        try {
          const html = await page.content()
          await artifactSession.writeText("html", "snapshot.html", html)
          htmlSha256 = sha256(Buffer.from(html, "utf8"))
        } catch (error) {
          errors.push(serializeBrowserError("probe-error", error))
        }
      }

      if (capture.has("screenshot")) {
        try {
          const activePage = page
          await artifactSession.writeGenerated("screenshot", "screenshot.png", (path) => activePage.screenshot({ path, fullPage: true }).then(() => undefined))
          screenshotSha256 = await fileSha256(screenshotPath)
        } catch (error) {
          errors.push(serializeBrowserError("probe-error", error))
        }
      }
    }
    try {
      await settleBrowserNetworkTasks(networkTasks, livenessPolicy.networkSettleTimeoutMs)
    } catch (error) {
      errors.push(serializeBrowserError("probe-error", error))
    }
    const cleanupBrowser = { close: async () => {
      if (session) return
      try {
        await environmentRuntime?.close()
      } finally {
        if (!acquireBrowser) await browser.close()
      }
    } }
    for (const routeError of await closeBrowserAndDrainPreviewRoutes(cleanupBrowser, routeTracker)) {
      const browserCloseFailed = routeError.message.includes("operation=browser-close")
      if (!pendingError && browserPreviewCleanupErrorIsFatal(routeError) && (browserCloseFailed || runPlan.routeHostDrain === "required")) {
        pendingError = routeError
        progress.fail("probe-error", routeError)
      }
      errors.push(serializeBrowserError("probe-error", routeError))
    }
    abortSignal?.removeEventListener("abort", abortHandler)
    if (videoHandle) {
      // Read the finalized recording from staging, even if the browser is closed.
      try {
        const staged = (await readdir(videoSourceDirectory)).filter((entry) => entry.endsWith(".webm")).sort()
        if (staged.length === 0) throw new Error("wordpress.browser-probe capture=video produced no recording")
        const source = nodePathJoin(videoSourceDirectory, staged[0])
        await artifactSession.writeGenerated("video", "video.webm", (path) => copyFile(source, path))
        videoCaptured = true
      } catch (error) {
        errors.push(serializeBrowserError("probe-error", error))
      }
    }
    if (captureSelection.console) {
      await artifactSession.writeJsonLines("console", "console.jsonl", consoleMessages)
    }
    if (captureSelection.errors) {
      await artifactSession.writeJsonLines("errors", "errors.jsonl", errors)
    }
    if (captureSelection.network) {
      await artifactSession.writeJsonLines("network", "network.jsonl", network)
      await artifactSession.writeJson("requestCoverage", "request-coverage.json", browserRequestCoverageArtifact(network, startedAt))
      await artifactSession.writeJson("waterfall", "waterfall.json", browserProbeWaterfallArtifact(network, startedAt))
    }
    if (capture.has("websocket")) {
      await artifactSession.writeJson("websocket", "websocket.json", browserProbeWebSocketArtifact(webSockets, startedAt))
    }
    if (cpuProfile) {
      await writeBrowserCpuProfileArtifacts(artifactSession, cpuProfile)
    }
    if (checkpoints.length > 0) {
      await artifactSession.writeJsonLines("checkpoints", "checkpoints.jsonl", checkpoints)
    }
    if (memoryArtifact) {
      await artifactSession.writeJson("memory", "memory.json", memoryArtifact)
    }
    if (lifecycleArtifact) {
      await artifactSession.writeJson("lifecycle", "lifecycle.json", lifecycleArtifact)
    }
    if (performanceArtifact) {
      await artifactSession.writeJson("performance", "performance.json", performanceArtifact)
    }

    const redirectDiagnostics = browserRedirectDiagnosticsArtifact({
      artifactPath: `${browserFilesDirectory}/redirect-diagnostics.json`,
      error: pendingError,
      finalAttemptedUrl: finalUrl,
      network,
      requestedUrl: targetUrl,
    })
    if (redirectDiagnostics) {
      await artifactSession.writeJson("redirectDiagnostics", "redirect-diagnostics.json", redirectDiagnostics)
    }
    const diagnostics: BrowserProbeCollectedDiagnostic[] = []
    for (const provider of activeDiagnosticProviders) {
      if (!sitePhp) break
      const collected = await runBoundedBrowserDiagnostic({
        command,
        phase: `diagnostics-collect:${provider.id}`,
        operation: provider.collect({
          artifactPath: `${browserFilesDirectory}/${provider.id}-diagnostics.json`,
          command,
          network,
          runPlaygroundCommand: sitePhp.runPlaygroundCommand,
          server: sitePhp.server,
          setupResult: diagnosticSetupResults.get(provider.id),
        }),
        timeoutMs: diagnosticsTimeoutMs,
        onError: (error) => errors.push(serializeBrowserError("probe-error", error)),
      })
      const diagnostic = collected.ok ? collected.value : undefined
      if (diagnostic) {
        diagnostics.push(diagnostic)
        await artifactSession.writeJson(diagnostic.key, diagnostic.fileName, diagnostic.artifact)
      }
    }
    const wordpressDiagnostics = diagnostics.find((diagnostic): diagnostic is BrowserProbeCollectedDiagnostic & { key: "wordpressDiagnostics"; summary: BrowserWordPressDiagnosticsSummary } => diagnostic.key === "wordpressDiagnostics")
    const result = new BrowserProbeSessionResultBuilder().compose({
      assertions: assertionResults,
      authSummary,
      browser: browserMetadata,
      browserFilesDirectory,
      capabilities: capabilityDiagnostics,
      capture,
      captureSelection,
      checkpoints,
      command,
      consoleMessages,
      context: contextDetails,
      cpuProfile: cpuProfile?.summary,
      durationMs,
      errors,
      failFast,
      finalUrl,
      hashes: {
        ...(capture.has("html") ? { htmlSha256 } : {}),
        ...(capture.has("screenshot") ? { screenshotSha256 } : {}),
        ...(capture.has("video") ? { videoCaptured } : {}),
      },
      lifecycleArtifact,
      lifecycleSelectors,
      liveness: { wallTimeoutMs, stallTimeoutMs, networkSettleTimeoutMs: livenessPolicy.networkSettleTimeoutMs },
      memoryArtifact,
      network,
      ...(browserPreviewNetworkPolicyIsActive(networkPolicy) ? { networkPolicySummary: browserPreviewNetworkPolicySummary(networkPolicy) } : {}),
      performanceArtifact,
      prePageScriptMetadata,
      preview,
      ...(siteTarget.previewProxyDiagnostics ? { previewProxyDiagnostics: siteTarget.previewProxyDiagnostics } : {}),
      progress,
      redirectDiagnostics: redirectDiagnostics ? { summary: redirectDiagnostics.summary } : undefined,
      requestedUrl: targetUrl,
      scriptResult,
      startedAt,
      startedAtMs,
      target: browserSiteTargetEvidence(siteTarget),
      throttleId: throttleProfile?.id ?? null,
      topologyOrigins: topology.origins,
      viewport,
      waitFor,
      webSockets,
      windowLocationOrigin,
      wordpressDiagnostics: wordpressDiagnostics ? { summary: wordpressDiagnostics.summary } : undefined,
    })
    await artifactSession.writeJson("review", "review.json", result.review)
    artifact = result.artifact
    output = result.output
    await artifactSession.writeJson("summary", "summary.json", result.summary)
  }

  if (pendingError) {
    if (!artifact) {
      throw pendingError
    }
    throw new BrowserCommandArtifactError(pendingError.message, artifact)
  }
  if (!artifact) {
    throw new Error("wordpress.browser-probe did not produce a browser artifact")
  }
  return {
    artifact,
    output: output ?? "",
  }
}

export type BoundedBrowserDiagnosticResult<T> = { ok: true; value: T } | { ok: false; error: Error }

/**
 * Runs a best-effort browser diagnostic provider operation under a bounded wall timeout.
 *
 * Diagnostic providers shell out to playground commands (e.g. wordpress.browser-diagnostics-setup)
 * that can wedge under runtime contention. Without a bound, a stuck provider rides the recipe-level
 * timeout — observed as wordpress.capture-html hanging for the full recipe budget while the sibling
 * navigation path failed fast. This wraps the operation so it fails fast with a clear, non-empty
 * liveness error that is surfaced through onError as a non-fatal probe error rather than aborting
 * the capture. The discriminated result distinguishes a legitimately resolved value (including
 * undefined or false) from a timeout/failure.
 */
export async function runBoundedBrowserDiagnostic<T>({
  command,
  phase,
  operation,
  timeoutMs,
  onError,
}: {
  command: string
  phase: string
  operation: Promise<T>
  timeoutMs: number
  onError: (error: Error) => void
}): Promise<BoundedBrowserDiagnosticResult<T>> {
  try {
    const value = await withBrowserCommandLiveness({
      command,
      phase,
      operation,
      policy: { wallTimeoutMs: timeoutMs, idleTimeoutMs: 0 },
    })
    return { ok: true, value }
  } catch (error) {
    const normalized = redactError(error, { redactAllUrlQueryValues: true, redactUrlHash: true, redactQueryAssignments: true })
    onError(normalized)
    return { ok: false, error: normalized }
  }
}

function browserProbeProfileIds(args: string[]): string[] {
  const raw = argValue(args, "profiles")?.trim()
  if (!raw) {
    return []
  }
  return raw.split(",").map((profile) => profile.trim()).filter(Boolean)
}

function browserProbeProfile(profileId: string): BrowserProbeProfileDefinition {
  const profile = BROWSER_PROBE_PROFILES[profileId as keyof typeof BROWSER_PROBE_PROFILES]
  if (!profile) {
    throw new Error(`wordpress.browser-probe unknown profile: ${profileId}. Supported profiles: ${BROWSER_PROBE_CHROMIUM_PROFILE_IDS.join(", ")}`)
  }
  return profile
}

async function browserProbeRunPlanFromArgs(args: string[], profileId: string | undefined, artifactRoot: string): Promise<BrowserProbeRunPlan> {
  const capture = new Set(commaListArg(args, "capture"))
  if (capture.size === 0) {
    capture.add("console")
    capture.add("errors")
    capture.add("html")
    capture.add("network")
    capture.add("screenshot")
  }
  const requestedViewport = viewportArg(args, "viewport")
  const throttleProfile = browserProbeThrottleProfile(args)
  return {
    url: argValue(args, "url")?.trim() ?? "",
    capture,
    waitFor: argValue(args, "wait-for")?.trim() || "domcontentloaded",
    durationMs: durationArg(args, "duration", 0),
    requestedViewport,
    throttleProfile,
    requestedContext: browserProbeContextRequest(args, requestedViewport, profileId, throttleProfile?.id),
    prePageScript: argValue(args, "pre-page-script"),
    script: argValue(args, "script"),
    authRequest: browserAuthRequest(args),
    loginRequest: browserWordPressLoginRequest(args, "wordpress.browser-probe"),
    storageStateImport: await browserStorageStateImportFromArgs(args, "wordpress.browser-probe", artifactRoot),
    routeHostDrain: routeHostDrainMode(args),
    failFast: strictBooleanArg(args, "fail-fast", false),
    stallTimeoutMs: durationArg(args, "stall-timeout", 0),
    wallTimeoutMs: durationArg(args, "timeout", browserCommandLivenessPolicy().wallTimeoutMs),
    lifecycleSelectors: commaListArg(args, "observe"),
    assertions: browserProbeAssertionsFromArgs(args),
    cpuProfileIntervalUs: browserCpuProfileIntervalArg(args),
  }
}

function routeHostDrainMode(args: string[]): "required" | "advisory" {
  const raw = argValue(args, "route-host-drain")?.trim() || "required"
  if (raw === "required" || raw === "advisory") {
    return raw
  }
  throw new Error(`wordpress.browser-probe route-host-drain supports required or advisory: ${raw}`)
}

function browserProbeProfileArgs(args: string[], profile: BrowserProbeProfileDefinition): string[] {
  const explicitOverrideKeys = new Set(args.map((arg) => arg.match(/^([^=]+)=/)?.[1]).filter((key): key is string => typeof key === "string" && BROWSER_PROBE_PROFILE_OVERRIDES.has(key)))
  return [
    ...args.filter((arg) => !arg.startsWith("profiles=") && !arg.startsWith("profile=")),
    `profile=${profile.id}`,
    ...profile.args.filter((arg) => {
      const key = arg.match(/^([^=]+)=/)?.[1]
      return !key || !explicitOverrideKeys.has(key)
    }),
  ]
}

function browserProbeThrottleProfile(args: string[]): BrowserProbeThrottleProfileDefinition | undefined {
  const profileId = argValue(args, "throttle")?.trim()
  if (!profileId || profileId === "none") {
    return undefined
  }

  const profile = BROWSER_PROBE_THROTTLE_PROFILES[profileId]
  if (!profile) {
    throw new Error(`wordpress.browser-probe unknown throttle profile: ${profileId}. Supported profiles: ${BROWSER_PROBE_THROTTLE_PROFILE_IDS.join(", ")}`)
  }
  return profile
}

async function applyBrowserProbeThrottleProfile(page: import("playwright").Page, profile: BrowserProbeThrottleProfileDefinition): Promise<void> {
  const session = await page.context().newCDPSession(page)
  try {
    await Promise.all([
      session.send("Network.enable").catch(() => undefined),
      session.send("Emulation.setCPUThrottlingRate", { rate: profile.cpuSlowdownRate }).catch(() => undefined),
    ])
    await session.send("Network.emulateNetworkConditions", {
      offline: profile.network.offline,
      latency: profile.network.latencyMs,
      downloadThroughput: profile.network.downloadThroughputBytesPerSecond,
      uploadThroughput: profile.network.uploadThroughputBytesPerSecond,
    }).catch(() => undefined)
  } finally {
    await session.detach().catch(() => undefined)
  }
}

function browserProbeScriptMetadata(source: string): BrowserProbeScriptMetadata {
  return {
    sha256: sha256(Buffer.from(source, "utf8")),
    bytes: Buffer.byteLength(source, "utf8"),
  }
}

function browserProbeContextRequest(args: string[], viewport: { width: number; height: number } | undefined, profileId?: string, throttleProfileId?: string): BrowserProbeContextDetails["requested"] {
  const browser = argValue(args, "browser")?.trim()
  const device = argValue(args, "device")?.trim()
  const locale = argValue(args, "locale")?.trim()
  const permissions = commaListArg(args, "permissions")
  const timezone = argValue(args, "timezone")?.trim()
  const userAgent = argValue(args, "user-agent")?.trim()
  const geolocation = browserProbeGeolocation(args)
  return {
    ...(browser ? { browser } : {}),
    ...(device ? { device } : {}),
    ...(locale ? { locale } : {}),
    ...(permissions.length > 0 ? { permissions } : {}),
    ...(geolocation ? { geolocation } : {}),
    ...(profileId ? { profile: profileId } : {}),
    ...(throttleProfileId ? { throttle: throttleProfileId } : {}),
    ...(timezone ? { timezone } : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(viewport ? { viewport } : {}),
  }
}

function browserProbeGeolocation(args: string[]): BrowserProbeContextDetails["requested"]["geolocation"] {
  const latitudeRaw = argValue(args, "geolocation-latitude")?.trim()
  const longitudeRaw = argValue(args, "geolocation-longitude")?.trim()
  const accuracyRaw = argValue(args, "geolocation-accuracy")?.trim()
  const permissionRaw = argValue(args, "geolocation-permission")?.trim()
  if (!latitudeRaw && !longitudeRaw && !accuracyRaw && !permissionRaw) return undefined
  if (!latitudeRaw || !longitudeRaw) throw new Error("wordpress.browser-probe geolocation requires both geolocation-latitude and geolocation-longitude.")
  return browserGeolocation({
    latitude: Number(latitudeRaw),
    longitude: Number(longitudeRaw),
    ...(accuracyRaw ? { accuracy: Number(accuracyRaw) } : {}),
    permission: (permissionRaw ?? "prompt") as BrowserGeolocationPermissionState | "default",
  })
}

function browserProbeContextPermissions(requested: BrowserProbeContextDetails["requested"]): string[] {
  const permissions = requested.permissions ?? []
  if (!requested.geolocation) return permissions
  const withoutGeolocation = permissions.filter((permission) => permission !== "geolocation")
  return requested.geolocation.permission === "granted" ? [...new Set([...withoutGeolocation, "geolocation"])] : withoutGeolocation
}

async function browserProbeContextDetails(page: import("playwright").Page, requested: BrowserProbeContextDetails["requested"], viewport: BrowserProbeViewport | null, permissions: string[], capabilities: BrowserProbeCapabilityDiagnostics): Promise<BrowserProbeContextDetails> {
  const effective = await page.evaluate(() => ({
    locale: navigator.language || undefined,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
  })).catch(() => ({ locale: undefined, timezone: undefined }))

  return {
    requested,
    effective: {
      ...(requested.browser ? { browser: requested.browser } : {}),
      ...(requested.device ? { device: requested.device } : {}),
      ...(effective.locale ? { locale: effective.locale } : {}),
      ...(requested.permissions || permissions.length > 0 ? { permissions } : {}),
      ...(requested.geolocation ? { geolocation: { ...requested.geolocation, permission: capabilities.geolocation?.effective.permission === "granted" || capabilities.geolocation?.effective.permission === "denied" || capabilities.geolocation?.effective.permission === "prompt" ? capabilities.geolocation.effective.permission : requested.geolocation.permission } } : {}),
      ...(requested.profile ? { profile: requested.profile } : {}),
      ...(requested.throttle ? { throttle: requested.throttle } : {}),
      ...(effective.timezone ? { timezone: effective.timezone } : {}),
      ...(viewport?.userAgent ? { userAgent: viewport.userAgent } : {}),
      viewport,
    },
  }
}

async function browserProbeCapabilityDiagnostics(page: import("playwright").Page, viewport: BrowserProbeViewport | null, requestedGeolocation: BrowserProbeContextDetails["requested"]["geolocation"]): Promise<BrowserProbeCapabilityDiagnostics> {
  const fallback: BrowserProbeCapabilityDiagnostics = {
    secureContext: false,
    userAgent: viewport?.userAgent ?? "",
    viewport: viewport ? browserProbeCapabilityViewport(viewport) : null,
    maxTouchPoints: 0,
    paymentRequest: { available: false },
    permissions: {},
    ...(requestedGeolocation ? { geolocation: {
      requested: requestedGeolocation,
      effective: { latitude: requestedGeolocation.latitude, longitude: requestedGeolocation.longitude, ...(requestedGeolocation.accuracy !== undefined ? { accuracy: requestedGeolocation.accuracy } : {}), permission: "unsupported" },
      support: { coordinates: "unsupported", permission: "unsupported", unavailable: "unsupported", reason: "Browser capability diagnostics were unavailable." },
    } } : {}),
  }

  return page.evaluate(async ({ probeViewport, requestedGeolocation }) => {
    const resolvedOptions = Intl.DateTimeFormat().resolvedOptions()
    const permissionNames = ["clipboard-read", "clipboard-write", "geolocation", "notifications", "payment-handler"]
    const permissions: BrowserProbeCapabilityDiagnostics["permissions"] = {}
    const permissionsApi = (navigator as typeof navigator & { permissions?: { query?: (descriptor: { name: string }) => Promise<{ state?: string }> } }).permissions
    const normalizePermissionState = (state: unknown): BrowserProbeCapabilityDiagnostics["permissions"][string]["state"] => {
      if (state === "granted" || state === "denied" || state === "prompt") {
        return state
      }
      return typeof state === "string" ? "error" : "unsupported"
    }

    for (const name of permissionNames) {
      if (!permissionsApi?.query) {
        permissions[name] = { state: "unsupported" }
        continue
      }

      try {
        const status = await permissionsApi.query({ name })
        permissions[name] = { state: normalizePermissionState(status.state) }
      } catch {
        permissions[name] = { state: "unsupported" }
      }
    }

    const geolocationPermission = permissions.geolocation?.state ?? "unsupported"
    return {
      secureContext: Boolean(window.isSecureContext),
      userAgent: navigator.userAgent || "",
      language: navigator.language || undefined,
      languages: Array.isArray(navigator.languages) ? navigator.languages.slice(0, 10).filter((language) => typeof language === "string" && language.length > 0) : undefined,
      locale: resolvedOptions.locale || navigator.language || undefined,
      timezone: resolvedOptions.timeZone || undefined,
      viewport: probeViewport ? {
        width: probeViewport.width,
        height: probeViewport.height,
        deviceScaleFactor: probeViewport.deviceScaleFactor,
        isMobile: probeViewport.isMobile,
        hasTouch: probeViewport.hasTouch,
      } : null,
      maxTouchPoints: typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0,
      paymentRequest: { available: typeof (window as typeof window & { PaymentRequest?: unknown }).PaymentRequest === "function" },
      permissions,
      ...(requestedGeolocation ? { geolocation: {
        requested: requestedGeolocation,
        effective: { latitude: requestedGeolocation.latitude, longitude: requestedGeolocation.longitude, ...(requestedGeolocation.accuracy !== undefined ? { accuracy: requestedGeolocation.accuracy } : {}), permission: geolocationPermission },
        support: { coordinates: "supported" as const, permission: geolocationPermission === "unsupported" ? "unsupported" as const : "supported" as const, unavailable: "unsupported" as const, reason: "This provider supports browser-context coordinates and permission state, but cannot deterministically emulate unavailable position or timeout without page-level mocking." },
      } } : {}),
    }
  }, { probeViewport: viewport, requestedGeolocation }).catch(() => fallback)
}

function browserProbeCapabilityViewport(viewport: BrowserProbeViewport): BrowserProbeCapabilityDiagnostics["viewport"] {
  return {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: viewport.deviceScaleFactor,
    isMobile: viewport.isMobile,
    hasTouch: viewport.hasTouch,
  }
}
