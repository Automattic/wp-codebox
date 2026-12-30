import { join } from "node:path"
import { artifactManifestFile, type ArtifactManifestFile, type ArtifactManifestFileOptions, type ArtifactReviewBrowserSummary, type BrowserAdaptiveExplorationResult, type BrowserEnvironment, type BrowserInteractionTarget, type BrowserEnvironmentCapabilityResult, type BrowserGeolocation, type JsonValue, type ResolvedBrowserEnvironment, type TransportFaultCapability } from "@automattic/wp-codebox-core"
import type { PlaygroundPreviewProxyDiagnostics } from "./preview-server.js"
import type { Request } from "playwright"
import type { BrowserCpuProfileTotals } from "./browser-cpu-profile.js"

export type BrowserArtifact = BrowserProbeArtifact | BrowserActionsArtifact | BrowserEditorOpenArtifact | BrowserEditorActionsArtifact | BrowserEditorValidateBlocksArtifact | BrowserScenarioArtifact | BrowserVisualCompareArtifact | BrowserLayoutSweepArtifact

export type BrowserArtifactType = BrowserArtifact["artifactType"]

export interface BrowserArtifactBase {
  artifactType: "probe" | "actions" | "editor-open" | "editor-actions" | "editor-validate-blocks" | "scenario" | "visual-compare" | "layout-sweep"
  requestedUrl: string
  url: string
  preview: BrowserProbePreviewRouting
  previewProxy?: PlaygroundPreviewProxyDiagnostics
  networkPolicy?: BrowserProbeNetworkPolicySummary
  localPreviewOrigin?: string
  requestedPreviewOrigin?: string
  effectivePreviewOrigin?: string
  canonicalBrowserOrigin?: string
  localProxyOrigin?: string
  upstreamRuntimeOrigin?: string
  prePageScript?: BrowserProbeScriptMetadata
  files: BrowserArtifactFiles
  summary: BrowserArtifactSummary
}

export interface BrowserProbeArtifact extends BrowserArtifactBase {
  artifactType: "probe"
  files: BrowserArtifactFiles & { summary: string }
}

export interface BrowserActionsArtifact extends BrowserArtifactBase {
  artifactType: "actions"
  files: BrowserArtifactFiles & { summary: string }
  summary: BrowserArtifactSummary & { actions: number; steps: number }
}

export interface BrowserEditorOpenArtifact extends BrowserArtifactBase {
  artifactType: "editor-open"
  files: BrowserArtifactFiles & { summary: string }
}

export interface BrowserEditorActionsArtifact extends BrowserArtifactBase {
  artifactType: "editor-actions"
  files: BrowserArtifactFiles & { summary: string }
  summary: BrowserArtifactSummary & { actions: number; steps: number }
}

export interface BrowserEditorValidateBlocksArtifact extends BrowserArtifactBase {
  artifactType: "editor-validate-blocks"
  files: BrowserArtifactFiles & { summary: string; validateBlocks: string }
  summary: BrowserArtifactSummary & { editorValidateBlocks: BrowserEditorValidateBlocksSummary }
}

export interface BrowserScenarioArtifact extends BrowserArtifactBase {
  artifactType: "scenario"
  files: BrowserArtifactFiles & { summary: string }
}

export interface BrowserVisualCompareArtifact extends BrowserArtifactBase {
  artifactType: "visual-compare"
  files: BrowserArtifactFiles & { summary: string; sourceScreenshot: string | string[]; candidateScreenshot: string | string[]; diffScreenshot: string | string[]; visualDiff: string | string[] }
  summary: BrowserArtifactSummary & { visualCompare: NonNullable<BrowserArtifactSummary["visualCompare"]> }
}

export interface BrowserLayoutSweepArtifact extends BrowserArtifactBase {
  artifactType: "layout-sweep"
  files: BrowserArtifactFiles & { summary: string; layoutSweep: string }
  summary: BrowserArtifactSummary & { layoutSweep: NonNullable<BrowserArtifactSummary["layoutSweep"]> }
}

export interface BrowserArtifactFiles {
  actions?: string
  editorState?: string
  editorValidity?: string
  validateBlocks?: string
  steps?: string
  checkpoints?: string
  console?: string
  errors?: string
  html?: string
  lifecycle?: string
  memory?: string
  network?: string
  requestCoverage?: string
  waterfall?: string
  websocket?: string
  cpuProfile?: string
  cpuProfileSummary?: string
  requestInitiators?: string
  phpProfile?: string
  performance?: string
  review?: string
  screenshot?: string
  screenshots?: string[]
  video?: string
  traces?: string[]
  domSnapshots?: string[]
  verifierResults?: string[]
  actionCorpus?: string
  adaptiveExploration?: string
  sourceScreenshot?: string | string[]
  candidateScreenshot?: string | string[]
  sourceDomSnapshot?: string | string[]
  candidateDomSnapshot?: string | string[]
  diffScreenshot?: string | string[]
  visualDiff?: string | string[]
  visualExplanation?: string | string[]
  blocksEngineVisualParity?: string | string[]
  redirectDiagnostics?: string
  wordpressDiagnostics?: string
  transportFaults?: string
  requestRules?: string
  layoutSweep?: string
  summary: string
}

export interface BrowserRedirectDiagnosticsSummary {
  status: "captured" | "not-applicable"
  artifact?: string
  classification: "redirect-loop" | "redirect-chain"
  reason: string
  documentEvents: number
  redirectResponses: number
  repeatedUrls: Array<{ url: string; count: number }>
  repeatedHosts: Array<{ host: string; count: number }>
  repeatedPaths: Array<{ path: string; count: number }>
  firstUrl?: string
  lastUrl?: string
  finalAttemptedUrl?: string
  sanitizedQueryKeys: string[]
  redactedQueryKeys: string[]
}

export interface BrowserWordPressDiagnosticsSummary {
  status: "captured" | "clean" | "unavailable"
  artifact?: string
  document5xxResponses: number
  diagnostics: number
  fatalErrors: number
  classifications: string[]
}

export interface BrowserArtifactSummary {
  actions?: number
  editor?: {
    kind: string
    postId?: number
    postType?: string
    title?: string
    blockCount?: number
    storesAvailable: boolean
  }
  editorValidity?: BrowserEditorValiditySummary
  editorValidateBlocks?: BrowserEditorValidateBlocksSummary
  editorReadiness?: BrowserEditorReadinessSummary
  editorPresentation?: BrowserEditorPresentationSummary
  editorSave?: BrowserEditorSaveSummary
  editorCanvas?: BrowserEditorCanvasProbeSummary
  editorCapabilities?: { clipboard: "unsupported" }
  steps?: number
  assertions?: BrowserAssertionsSummary
  consoleMessages: number
  errors: number
  finalUrl: string
  windowLocationOrigin?: string
  htmlSnapshot: boolean
  domSnapshots?: Array<{
    screenshot: string
    snapshot: string
    step?: { index: number; name?: string; kind: string }
    elementCount: number
    capturedElements: number
    truncated: boolean
  }>
  verifierResults?: Array<{
    step: { index: number; kind: "callTool"; tool: string }
    status: "unsupported" | "ok" | "error"
    artifact: string
  }>
  actionCorpus?: {
    schema: "wp-codebox/browser-action-corpus/v1"
    seed: string
    descriptorsDiscovered: number
    descriptorsSelected: number
    stepsPlanned: number
    artifact: string
  }
  adaptiveExploration?: {
    schema: "wp-codebox/browser-adaptive-exploration/v1"
    seed: string
    status: "completed" | "findings" | "incomplete"
    states: number
    transitions: number
    findings: number
    budgetExhausted?: BrowserAdaptiveExplorationResult["summary"]["budgetExhausted"]
    artifact: string
  }
  networkPolicy?: BrowserProbeNetworkPolicySummary
  previewProxy?: PlaygroundPreviewProxyDiagnostics
  lifecycle?: BrowserProbeLifecycleSummary
  liveness?: {
    wallTimeoutMs?: number
    stallTimeoutMs?: number
    networkSettleTimeoutMs?: number
  }
  memory?: BrowserProbeMemorySummary
  metrics?: Record<string, number>
  networkEvents: number
  webSockets?: BrowserProbeWebSocketSummary
  cpuProfile?: BrowserCpuProfileTotals
  phaseMetrics?: BrowserProbePhaseMetricsArtifact
  performance?: BrowserProbePerformanceSummary
  progress?: BrowserProbeProgressSummary
  review?: BrowserProbeReviewSummary
  redirectDiagnostics?: BrowserRedirectDiagnosticsSummary
  wordpressDiagnostics?: BrowserWordPressDiagnosticsSummary
  requestRules?: BrowserRequestRulesSummary
  transportFaults?: {
    seed: string
    adapter: string
    fidelity: TransportFaultCapability[]
    matchedRequests: number
    consumedSequenceEntries: number
    unmatchedRules: string[]
    artifact: string
  }
  context?: BrowserProbeContextDetails
  auth?: BrowserProbeAuthSummary
  /** Present for non-Playground targets: which site the browser drove and whether it is disposable. */
  target?: { kind: "playground" | "existing-site"; origin: string; disposable: boolean }
  multiActor?: {
    seed: string
    finalState: "completed" | "failed"
    actors: string[]
    replay: string
  }
  capabilities?: BrowserProbeCapabilityDiagnostics
  environment?: {
    requested: BrowserEnvironment
    resolved: BrowserEnvironment
    observed?: {
      viewport: { width: number; height: number }
      deviceScaleFactor: number
      hasTouch: boolean
      maxTouchPoints: number
      userAgent: string
      locale: string
      timezone?: string
      online: boolean
      geolocationPermission?: "granted" | "denied" | "prompt" | "unsupported"
      geolocation?: { latitude: number; longitude: number; accuracy: number }
    }
    provider?: ResolvedBrowserEnvironment["provider"]
    capabilities: BrowserEnvironmentCapabilityResult[]
    unsupported: string[]
    inconclusive: string[]
  }
  replayability: BrowserProbeReplayability
  screenshot: boolean
  video?: boolean
  visualCompare?: {
    status: string
    mismatchRatio?: number
    mismatchPixels?: number
    totalPixels?: number
    overlapMismatchRatio?: number
    overlapMismatchPixels?: number
    overlapPixels?: number
    dimensionDeltaPixels?: number
    dimensionDeltaRatio?: number
    dimensionMismatch?: boolean
    captureDiagnostics?: unknown
    explanation?: string
    blocksEngineVisualParity?: string
  }
  layoutSweep?: {
    schema: "wp-codebox/layout-sweep/v1"
    status: "passed" | "failed"
    findings: number
    unsuppressedFindings: number
    resizes: number
  }
  scriptResult?: unknown
  viewport: BrowserProbeViewport | null
}

export interface BrowserEditorValiditySummary {
  schema: "wp-codebox/editor-validity/v1"
  status: "clean" | "warnings" | "unavailable"
  warningCount: number
  selectors: string[]
  messages: string[]
}

export interface BrowserEditorValidateBlocksSummary {
  schema: "wp-codebox/editor-validate-blocks/v1"
  totalBlocks: number
  validBlocks: number
  invalidBlocks: number
  validationMethod: "wp.blocks.validateBlock"
  validationProvider: string
  contentSource: "argument" | "edited-post-content"
  blockTypesRegistered: number
}

export interface BrowserEditorReadinessSummary {
  schema: "wp-codebox/editor-readiness/v1"
  status: "ready"
  storesAvailable: boolean
  canSave: boolean
  blockTypesRegistered?: number
  postId?: number
  postType?: string
}

export interface BrowserEditorIdleCanvasSummary {
  schema: "wp-codebox/editor-idle-canvas/v1"
  status: "captured" | "unavailable"
  onboardingModalCount?: number
  onboardingModals?: Array<{
    selectors: string[]
    tag: string
    className: string
    role?: string
    ariaLabel?: string
    text: string
    controls: Array<{ tag: string; className: string; ariaLabel?: string; text: string; disabled: boolean }>
  }>
  preferences?: {
    welcomeGuide?: boolean
    welcomeGuideTemplate?: boolean
    editPostWelcomeGuideActive?: boolean
  }
}

export interface BrowserEditorPresentationMatchSummary {
  schema: "wp-codebox/editor-presentation-match/v1"
  status: "passed" | "failed" | "unavailable"
  diagnostic?: string
  equivalentCanvasWidths?: boolean
  majorGeometryDrift?: boolean
  majorVisualDivergence?: boolean
  comparison?: BrowserEditorPresentationComparison
  unreadableContent?: boolean
  hiddenContent?: boolean
  unresolvedAssetCount?: number
  frontendScreenshot?: string
  editorScreenshot?: string
  diffScreenshot?: string
  geometry?: {
    frontend: BrowserEditorPresentationSurfaceGeometry
    liveEditor: BrowserEditorPresentationSurfaceGeometry
    isolatedEditor: BrowserEditorPresentationSurfaceGeometry
  }
}

export interface BrowserEditorPresentationComparison {
  pixelThreshold: number
  overlapMismatchThreshold: number
  dimensionDriftThreshold: number
  mismatchPixels: number
  totalPixels: number
  mismatchRatio: number
  overlapMismatchPixels: number
  overlapPixels: number
  overlapMismatchRatio: number
  dimensionDeltaPixels: number
  dimensionDeltaRatio: number
}

export interface BrowserEditorPresentationSurfaceGeometry {
  width: number
  height: number
  childCount: number
  presentationResetPresent: boolean
  marginRules: Array<{ selector: string; declaration: string; origin: string }>
  style: { display: string; marginTop: string; marginBottom: string; maxWidth: string; minHeight: string; paddingTop: string; paddingBottom: string }
  children: Array<{ tag: string; className: string; blockType?: string; top: number; width: number; height: number; marginTop: string; marginBottom: string; maxWidth: string; minHeight: string; paddingTop: string; paddingBottom: string }>
  descendants: Array<{ path: string; tag: string; className: string; text: string; top: number; left: number; width: number; height: number; display: string; position: string; marginTop: string; marginBottom: string; maxWidth: string; minHeight: string; paddingTop: string; paddingBottom: string; gap: string; gridTemplateColumns: string; fontSize: string; lineHeight: string }>
}

export interface BrowserEditorPresentationSummary {
  schema: "wp-codebox/editor-presentation/v1"
  canvasDocumentType: "iframe" | "parent"
  iframeCount: number
  iframeStylesheetUrlCount: number
  iframeStylesheetUrls: string[]
  generatedPresentationIdentityCount: number
  generatedPresentationIdentities: string[]
  expectedGeneratedPresentationIdentities?: string[]
  expectedGeneratedPresentationIdentitiesComplete?: boolean
  idleCanvas?: BrowserEditorIdleCanvasSummary
  matchedRendering?: BrowserEditorPresentationMatchSummary
}

export interface BrowserEditorSaveSummary {
  schema: "wp-codebox/editor-save/v1"
  status: "saved"
  method: "core/editor.savePost"
  postId?: number
  postType?: string
  markerPresent?: boolean
  contentSha256?: string
}

export interface BrowserProbeAuthSummary {
  mode: "wordpress-admin" | "wordpress-login" | "storage-state"
  userId?: number
  /** Login name used with wordpress-login. The password is never recorded. */
  user?: string
  cookieCount: number
  cookieHosts: Array<{ host: string; cookieCount: number }>
  storageState?: {
    status: "ready" | "unsupported" | "error"
    source: "inline" | "file"
    schema?: string
    kind?: string
    cookieCount: number
    cookieHosts: Array<{ host: string; cookieCount: number }>
    originCount: number
    diagnostics: Array<{ code: string; severity: "error" | "warning" | "info"; message: string; details?: Record<string, unknown> }>
  }
}

export interface BrowserEditorCanvasProbeSummary {
  ready: boolean
  readyMs: number | null
  iframeSelector: string
  layoutSelector: string
  blockSelector: string
  diagnostics: BrowserEditorCanvasProbeDiagnostic[]
  selectorSummary: BrowserEditorCanvasSelectorSummary
}

export interface BrowserEditorCanvasProbeDiagnostic {
  code: "iframe-missing" | "layout-missing" | "no-blocks" | "loading-state" | "timeout" | "screenshot-failed" | "screenshot-fallback"
  severity: "error" | "warning" | "info"
  message: string
  details?: Record<string, unknown>
}

export interface BrowserEditorCanvasSelectorSummary {
  groups: BrowserEditorCanvasSelectorGroupSummary[]
  totals: {
    selector_count: number
    missing_selector_count: number
    errored_selector_count: number
    matched_selector_count: number
    visible_selector_count: number
    nonzero_bounding_box_selector_count: number
  }
}

export interface BrowserEditorCanvasSelectorGroupSummary {
  name: string
  selectors: BrowserEditorCanvasSelectorMatchSummary[]
  selector_count: number
  missing_selector_count: number
  errored_selector_count: number
  matched_selector_count: number
  visible_selector_count: number
  nonzero_bounding_box_selector_count: number
}

export interface BrowserEditorCanvasSelectorMatchSummary {
  selector: string
  count: number
  visible_count: number
  nonzero_bounding_box_count: number
  first_match: {
    visible: boolean
    boundingBox: { x: number; y: number; width: number; height: number }
    text: string
  } | null
  error: string
}

export interface BrowserProbeReviewSummary {
  schema: "wp-codebox/browser-probe-review/v1"
  version: 1
  browser: {
    name: string
    channel: string
    version: string | null
  }
  runtime: {
    node: string
    platform: string
    arch: string
  }
  profile: {
    viewport: BrowserProbeViewport | null
    userAgent: string | null
    throttle: string | null
    waitFor: string
    durationMs: number
    context?: BrowserProbeContextDetails
    capabilities?: BrowserProbeCapabilityDiagnostics
  }
  timings: {
    startedAt: string
    finishedAt: string
    totalDurationMs: BrowserProbeMeasuredMetric
    navigation: BrowserProbeNavigationTimingSummary
    ttfbMs: BrowserProbeMeasuredMetric
    firstContentfulPaintMs: BrowserProbeMeasuredMetric
    largestContentfulPaintMs: BrowserProbeMeasuredMetric
    loadEventMs: BrowserProbeMeasuredMetric
  }
  lcp: {
    status: "available" | "missing"
    reason?: string
    element: string | null
    size: number | null
    url: string | null
  }
  errors: {
    console: BrowserProbeIssueSummary
    page: BrowserProbeIssueSummary
    probe: BrowserProbeIssueSummary
  }
  network: BrowserProbeNetworkReviewSummary
  webSockets?: BrowserProbeWebSocketReviewSummary
  redirectDiagnostics?: BrowserRedirectDiagnosticsSummary
  wordpressDiagnostics?: BrowserWordPressDiagnosticsSummary
  milestones: BrowserProbeMilestoneSummary
  artifacts: Record<string, BrowserProbeArtifactRef>
}

export interface BrowserProbeMeasuredMetric {
  status: "available" | "missing"
  value: number | null
  unit: "ms"
  reason?: string
}

export interface BrowserProbeIssueSummary {
  count: number
  status: "ok" | "issues" | "not-captured"
  artifact?: string
}

export interface BrowserProbeNetworkReviewSummary {
  status: "captured" | "not-captured"
  events: number
  responses: number
  failures: number
  byHost: Record<string, BrowserProbeNetworkCountSummary>
  byType: Record<string, BrowserProbeNetworkCountSummary>
  waterfall?: BrowserProbeArtifactRef
}

export interface BrowserProbeNetworkCountSummary {
  requests: number
  responses: number
  failures: number
  transferSizeBytes: number
}

export interface BrowserProbeWebSocketSummary {
  sockets: number
  closed: number
  errors: number
  framesSent: number
  framesReceived: number
  bytesSent: number
  bytesReceived: number
}

export interface BrowserProbeWebSocketReviewSummary extends BrowserProbeWebSocketSummary {
  status: "captured" | "not-captured"
  artifact?: BrowserProbeArtifactRef
}

export interface BrowserProbeMilestoneSummary {
  status: "captured" | "not-captured"
  count: number
  names: string[]
  artifact?: string
}

export interface BrowserProbeArtifactRef {
  path: string
  kind: "json" | "jsonl" | "html" | "png"
  sha256?: string
}

export interface BrowserProbeCapabilityDiagnostics {
  secureContext: boolean
  userAgent: string
  language?: string
  languages?: string[]
  locale?: string
  timezone?: string
  viewport: {
    width: number
    height: number
    deviceScaleFactor: number
    isMobile: boolean
    hasTouch: boolean
  } | null
  maxTouchPoints: number
  paymentRequest: {
    available: boolean
  }
  permissions: Record<string, BrowserProbePermissionState>
  geolocation?: {
    requested: BrowserGeolocation
    effective: {
      latitude: number
      longitude: number
      accuracy?: number
      permission: BrowserProbePermissionState["state"]
    }
    support: {
      coordinates: "supported" | "unsupported"
      permission: "supported" | "unsupported"
      unavailable: "unsupported"
      reason: string
    }
  }
}

export interface BrowserProbePermissionState {
  state: "granted" | "denied" | "prompt" | "unsupported" | "error"
}

export type BrowserProbePreviewMode = "local" | "public" | "secure"

export interface BrowserProbePreviewRouting {
  requestedMode: BrowserProbePreviewMode
  effectiveMode: BrowserProbePreviewMode
  localOrigin: string
  effectiveOrigin: string
  publicOrigin?: string
  secureContext?: boolean
  diagnostics: BrowserProbePreviewDiagnostic[]
}

export interface BrowserProbePreviewDiagnostic {
  code: string
  severity: "error" | "warning" | "info"
  message: string
  details?: Record<string, unknown>
}

export interface BrowserRequestRulesSummary {
  appliesTo: "non-safe" | "all"
  default: "allow" | "block"
  allowMutation: boolean
  allowed: number
  blocked: number
  /** Requests a fulfill rule answered with its canned response. */
  fulfilled: number
  /** Allowed, blocked, and fulfilled request counts per rule id (or `default` / `allow-mutation`). */
  counts: Record<string, { allowed: number; blocked: number; fulfilled?: number }>
  artifact: string
}

export interface BrowserProbeNetworkPolicySummary {
  mode: "allow" | "block" | "record"
  allowHosts: string[]
  navigateHosts: string[]
  blockHosts: string[]
  routeHosts: string[]
  recordExternal: boolean
  externalRequests: number
  blockedRequests: number
  hosts: Record<string, {
    requests: number
    external: boolean
    blocked: number
    routed: number
  }>
}

export interface BrowserProbeContextDetails {
  requested: {
    browser?: string
    device?: string
    locale?: string
    permissions?: string[]
    geolocation?: BrowserGeolocation
    profile?: string
    throttle?: string
    timezone?: string
    userAgent?: string
    viewport?: {
      width: number
      height: number
    }
  }
  effective: {
    browser?: string
    device?: string
    locale?: string
    permissions?: string[]
    geolocation?: BrowserGeolocation
    profile?: string
    throttle?: string
    timezone?: string
    userAgent?: string
    viewport: BrowserProbeViewport | null
  }
}

export interface BrowserProbeProgressSummary {
  status: "active" | "failed" | "stalled"
  startedAt: string
  lastProgressAt: string
  lastProgressSource: BrowserProbeProgressSource
  idleMs: number
  stallTimeoutMs?: number
  terminalFailure?: BrowserProbeTerminalFailure
}

export type BrowserProbeProgressSource = "navigation" | "network" | "websocket" | "console" | "pageerror" | "checkpoint" | "script" | "duration" | "probe-error"

export interface BrowserProbeTerminalFailure {
  message: string
  reason?: string
  details?: unknown
  timestamp: string
}

export interface BrowserProbeScriptMetadata {
  sha256: string
  bytes: number
}

export interface BrowserAssertionsSummary {
  total: number
  passed: number
  failed: number
  advisoryFailed?: number
  fatalFailed?: number
  results: BrowserStepAssertion[]
}

export interface BrowserProbeMetricDigest {
  final: number | null
  peak: number | null
}

export interface BrowserProbeMemorySummary {
  usedJSHeapSize: BrowserProbeMetricDigest
  totalJSHeapSize: BrowserProbeMetricDigest
  jsHeapSizeLimit: number | null
  domNodes: BrowserProbeMetricDigest
  documents: BrowserProbeMetricDigest
  jsEventListeners: BrowserProbeMetricDigest
}

export interface BrowserProbeLifecycleMetric {
  selector: string
  first_seen_ms: number | null
  first_visible_ms: number | null
  first_child_ms: number | null
  first_iframe_ms: number | null
  first_visible_iframe_ms: number | null
  first_button_ms: number | null
  first_visible_button_ms: number | null
  stable_visible_ms: number | null
  removed_count: number
  peak_child_count: number
  peak_iframe_count: number
  peak_visible_iframe_count: number
  peak_button_count: number
  peak_visible_button_count: number
  final_child_count: number
  final_iframe_count: number
  final_visible_iframe_count: number
  final_button_count: number
  final_visible_button_count: number
}

export interface BrowserProbeLifecycleSummary {
  schema: "wp-codebox/browser-lifecycle/v1"
  version: 1
  startedAtMs: number
  selectors: Record<string, BrowserProbeLifecycleMetric>
}

export interface BrowserProbeLifecycleArtifact {
  schema: "wp-codebox/browser-lifecycle/v1"
  version: 1
  capturedAt: string
  startedAtMs: number
  selectors: Record<string, BrowserProbeLifecycleMetric>
}

export interface BrowserProbePerformanceSummary {
  navigation: BrowserProbeNavigationTimingSummary
  paint: BrowserProbePaintTimingSummary
  resources: number
  transferSizeBytes: number
  encodedBodySizeBytes: number
  decodedBodySizeBytes: number
  longTasks: number
  longTaskDurationMs: number
  layoutShifts: BrowserProbeLayoutShiftSummary
  domNodes: BrowserProbeMetricDigest
  cdpMetrics: Record<string, BrowserProbeMetricDigest>
}

export interface BrowserProbeNavigationTimingSummary {
  type: string | null
  redirectCount: number
  durationMs: number | null
  domContentLoadedMs: number | null
  loadEventMs: number | null
  responseStartMs: number | null
  responseEndMs: number | null
  requestStartMs: number | null
  ttfbMs: number | null
  redirectMs: number | null
}

export interface BrowserProbePaintTimingSummary {
  firstPaintMs: number | null
  firstContentfulPaintMs: number | null
  largestContentfulPaintMs: number | null
  largestContentfulPaintSize: number | null
  largestContentfulPaintElement: string | null
  largestContentfulPaintUrl: string | null
}

export interface BrowserProbeLayoutShiftSummary {
  cls: number
  count: number
  totalCount: number
  max: number
}

export interface BrowserProbeLayoutShiftSourceRecord {
  selector: string | null
  node: string | null
  previousRect: Record<string, number | null>
  currentRect: Record<string, number | null>
}

export interface BrowserProbeLayoutShiftRecord {
  name: string
  startTime: number
  duration: number
  value: number
  hadRecentInput: boolean
  sources: BrowserProbeLayoutShiftSourceRecord[]
}

export interface BrowserProbeCheckpointRecord {
  schema: "wp-codebox/browser-checkpoint/v1"
  name: string
  metadata?: unknown
  timestamp: string
  metrics: BrowserProbeMetricsSnapshot
}

export interface BrowserProbeMetricsSnapshot {
  timestamp: string
  memory: {
    performanceMemory: {
      usedJSHeapSize: number | null
      totalJSHeapSize: number | null
      jsHeapSizeLimit: number | null
    }
    cdpHeap: {
      usedSize: number | null
      totalSize: number | null
    }
    domCounters: {
      documents: number | null
      nodes: number | null
      jsEventListeners: number | null
    }
  }
  performance: {
    cdpMetrics: Record<string, number>
    navigation: BrowserProbeNavigationTimingSummary
    paint: BrowserProbePaintTimingSummary
    dom: {
      nodes: number
      documents: number
      iframes: number
    }
    resources: {
      count: number
      transferSizeBytes: number
      encodedBodySizeBytes: number
      decodedBodySizeBytes: number
    }
    longTasks: {
      count: number
      totalDurationMs: number
      maxDurationMs: number
    }
    layoutShifts: BrowserProbeLayoutShiftSummary & {
      entries: BrowserProbeLayoutShiftRecord[]
    }
  }
}

export interface BrowserProbeMemoryArtifact {
  schema: "wp-codebox/browser-memory/v1"
  version: 1
  capturedAt: string
  final: BrowserProbeMetricsSnapshot["memory"]
  peak: BrowserProbeMemorySummary
  checkpoints: BrowserProbeCheckpointRecord[]
}

export interface BrowserProbePerformanceArtifact {
  schema: "wp-codebox/browser-performance/v1"
  version: 1
  capturedAt: string
  final: BrowserProbeMetricsSnapshot["performance"]
  peak: BrowserProbePerformanceSummary
  phaseMetrics?: BrowserProbePhaseMetricsArtifact
  checkpoints: BrowserProbeCheckpointRecord[]
}

export interface BrowserProbePhaseMetricsArtifact {
  schema: "wp-codebox/browser-phase-metrics/v1"
  version: 1
  capturedAt: string
  phases: BrowserProbePhaseMetric[]
}

export interface BrowserProbePhaseMetric {
  name: string
  checkpoint: string
  timestamp: string
  elapsedMs: number | null
  network: {
    requests: number
    responses: number
    failures: number
    transferSizeBytes: number
    responseBodySizeBytes: number
    firstRequest: BrowserProbePhaseFirstRequest | null
    firstRequestByHost: Record<string, BrowserProbePhaseFirstRequest>
  }
  errors: {
    console: number
    page: number
    probe: number
  }
  performance: {
    resources: number
    transferSizeBytes: number
    domNodes: number
    firstContentfulPaintMs: number | null
    largestContentfulPaintMs: number | null
  }
}

export interface BrowserProbePhaseFirstRequest {
  url: string
  host: string
  method: string
  resourceType: string
  timestamp: string
  elapsedMs: number | null
  status?: number
}

export interface BrowserProbeViewport {
  width: number
  height: number
  deviceScaleFactor: number
  isMobile: boolean
  hasTouch: boolean
  userAgent: string
}

export type BrowserProbeReplayability = "artifact-backed" | "partial" | "diagnostic-only"

export interface BrowserEvaluateResult {
  as?: string
  result: JsonValue
  bytes: number
  truncated: boolean
}

export interface BrowserStepRecord extends BrowserInteractionTarget {
  index: number
  kind: string
  status: "ok" | "failed"
  startedAt: string
  finishedAt: string
  durationMs: number
  videoOffsetMs?: { startMs: number; endMs: number }
  marker?: string
  url?: string
  text?: string
  key?: string
  waitFor?: string
  duration?: string
  /** Machine-readable assertion outcome for expect/evaluate steps. */
  assertion?: BrowserStepAssertion
  evaluate?: BrowserEvaluateResult
  readiness?: BrowserStepReadiness
  target?: BrowserStepScreenshotTarget
  screenshot?: string
  screenshotFallback?: BrowserStepScreenshotFallback
  verifierResult?: string
  finalUrl?: string
  error?: BrowserProbeErrorRecord
  editorMutation?: BrowserEditorMutationSummary
}

export interface BrowserEditorMutationSummary {
  status: "applied" | "no-op" | "failed"
  before: BrowserEditorStateSummary
  after?: BrowserEditorStateSummary
  failure?: string
}

export interface BrowserEditorStateSummary {
  blockCount?: number
  contentSha256?: string
  dirty?: boolean
  saving?: boolean
  savedContentSha256?: string
}

export interface BrowserStepScreenshotFallback {
  mode: "page-screenshot"
  reason: string
}

export interface BrowserStepScreenshotTarget {
  mode: "frame-selector" | "frame-url"
  selector?: string
  urlFragment?: string
  frameUrl?: string
}

export interface BrowserStepReadiness {
  mode: "page" | "frame-selector" | "frame-url"
  selector?: string
  urlFragment?: string
  ready: boolean
  waitedMs: number
  visibleElementCount: number
  textLength: number
  frameUrl?: string
}

export interface BrowserStepAssertion extends BrowserInteractionTarget {
  kind: "expect" | "evaluate" | "probe"
  id?: string
  status?: "pass" | "fail" | "warn" | "skipped"
  assertion?: string
  advisory?: boolean
  message?: string
  frameSelector?: string
  frameTarget?: BrowserStepAssertionFrameTarget
  frameUrl?: string
  state?: string
  expression?: string
  operator?: string
  expected?: unknown
  expectedBudget?: unknown
  actual?: unknown
  observed?: unknown
  supportingArtifacts?: string[]
  policyBlockedConsoleErrors?: { count: number; urls: string[] }
  passed: boolean
}

export interface BrowserStepAssertionFrameTarget {
  kind: "selector" | "url"
  value: string
  status: "resolved"
  url: string
}

export interface BrowserProbeErrorRecord {
  type: "pageerror" | "probe-error"
  name: string
  message: string
  stack?: string
  timestamp: string
}

export interface BrowserProbeNetworkRecord {
  type: "request" | "response" | "requestfailed"
  url: string
  method: string
  resourceType: string
  timestamp: string
  pending?: boolean
  status?: number
  statusText?: string
  ok?: boolean
  contentType?: string | null
  timing?: Record<string, number>
  sizes?: BrowserProbeNetworkSizes
  transferSize?: number
  bodySize?: number
  requestBodySize?: number
  responseBodySize?: number
  responseTextPreview?: string
  responseTextSha256?: string
  responseTextTruncated?: boolean
  /** Set when body capture skipped this record because the session body budget is spent. */
  responseTextOmitted?: "budget"
  /** Wrapped status of a WordPress.com `http_envelope=1` response (the HTTP status is 200). */
  envelopeStatus?: number
  /** Allowlisted identifying response headers (request ids, edge and cache headers); never cookies or auth. */
  responseHeaders?: Record<string, string>
  /** Monotonic per-session sequence number (browser sessions only); the live network cursor. */
  seq?: number
  failure?: ReturnType<Request["failure"]>
  /** True when a `blockRequests` / `navigate.block` pattern aborted the request. */
  blocked?: boolean
  /** The block pattern that aborted the request. */
  blockedPattern?: string
}

export interface BrowserProbeWebSocketRecord {
  url: string
  openedAt: string
  closedAt?: string
  lastFrameAt?: string
  lastErrorAt?: string
  framesSent: number
  framesReceived: number
  bytesSent: number
  bytesReceived: number
  errors: number
}

export interface BrowserProbeWebSocketArtifact {
  schema: "wp-codebox/browser-websocket/v1"
  version: 1
  capturedAt: string
  startedAt: string
  summary: BrowserProbeWebSocketSummary
  sockets: BrowserProbeWebSocketRecord[]
}

export interface BrowserProbeWaterfallArtifact {
  schema: "wp-codebox/browser-waterfall/v1"
  version: 1
  capturedAt: string
  startedAt: string
  summary: {
    requests: number
    responses: number
    failures: number
    transferSizeBytes: number
  }
  log: {
    version: "1.2"
    creator: { name: "wp-codebox"; version: "1" }
    entries: BrowserProbeWaterfallEntry[]
  }
}

export interface BrowserProbeWaterfallEntry {
  startedDateTime: string
  time: number
  request: {
    method: string
    url: string
  }
  response: {
    status: number
    statusText: string
    content: { mimeType: string }
    redirectURL: string
  }
  cache: Record<string, never>
  timings: {
    blocked: number
    dns: number
    connect: number
    ssl: number
    send: number
    wait: number
    receive: number
  }
  _wpCodebox: {
    type: BrowserProbeNetworkRecord["type"]
    pending?: boolean
    resourceType: string
    timestamp: string
    ok?: boolean
    transferSize?: number
    requestBodySize?: number
    responseBodySize?: number
    failure?: BrowserProbeNetworkRecord["failure"]
  }
}

export interface BrowserProbeNetworkSizes {
  requestBodySize: number
  requestHeadersSize: number
  responseBodySize: number
  responseHeadersSize: number
}

export function browserReviewSummary(probes: BrowserArtifact[]): ArtifactReviewBrowserSummary | undefined {
  if (probes.length === 0) {
    return undefined
  }

  const consoleMessages = probes.reduce((total, probe) => total + probe.summary.consoleMessages, 0)
  const errors = probes.reduce((total, probe) => total + probe.summary.errors, 0)
  const screenshots = probes.filter((probe) => probe.summary.screenshot).length
  const actions = probes.reduce((total, probe) => total + (probe.summary.actions ?? 0), 0)
  return {
    summary: `Browser evidence captured ${actions} action${actions === 1 ? "" : "s"}, ${consoleMessages} console message${consoleMessages === 1 ? "" : "s"}, ${errors} error${errors === 1 ? "" : "s"}, and ${screenshots} screenshot${screenshots === 1 ? "" : "s"}.`,
    probes: probes.map((probe) => ({
      url: probe.url,
      requestedUrl: probe.requestedUrl,
      preview: probe.preview,
      localPreviewOrigin: probe.localPreviewOrigin,
      requestedPreviewOrigin: probe.requestedPreviewOrigin,
      effectivePreviewOrigin: probe.effectivePreviewOrigin,
      canonicalBrowserOrigin: probe.canonicalBrowserOrigin,
      localProxyOrigin: probe.localProxyOrigin,
      upstreamRuntimeOrigin: probe.upstreamRuntimeOrigin,
      finalUrl: probe.summary.finalUrl,
      windowLocationOrigin: probe.summary.windowLocationOrigin,
      viewport: probe.summary.viewport,
      capabilities: probe.summary.capabilities,
      replayability: probe.summary.replayability,
      consoleMessages: probe.summary.consoleMessages,
      errors: probe.summary.errors,
      html: probe.files.html,
      lifecycle: probe.files.lifecycle,
      network: probe.files.network,
      waterfall: probe.files.waterfall,
      websocket: probe.files.websocket,
      networkEvents: probe.summary.networkEvents,
      webSockets: probe.summary.webSockets,
      screenshot: probe.files.screenshot,
      domSnapshots: probe.files.domSnapshots,
      console: probe.files.console,
      checkpoints: probe.files.checkpoints,
      errorsFile: probe.files.errors,
      editorState: probe.files.editorState,
      editorValidity: probe.files.editorValidity,
      memory: probe.files.memory,
      review: probe.files.review,
      actions: probe.files.steps ?? probe.files.actions,
      actionCount: probe.summary.steps ?? probe.summary.actions,
      steps: probe.files.steps,
      stepCount: probe.summary.steps,
      ...(probe.summary.assertions ? { assertions: { total: probe.summary.assertions.total, passed: probe.summary.assertions.passed, failed: probe.summary.assertions.failed } } : {}),
      performance: probe.files.performance,
      visualCompare: probe.summary.visualCompare,
      redirectDiagnostics: probe.summary.redirectDiagnostics,
      wordpressDiagnostics: probe.summary.wordpressDiagnostics,
      summaryFile: probe.files.summary,
    })),
  }
}

export function browserManifestFiles(artifactRoot: string, probes: BrowserArtifact[]): ArtifactManifestFile[] {
  if (probes.length === 0) {
    return []
  }

  const files = new Map<string, BrowserArtifactFileManifestEntry>()
  for (const probe of probes) {
    for (const file of browserArtifactFileEntries(probe)) {
      files.set(file.path, file.manifest)
    }
  }

  return [...files.entries()].map(([path, entry]) => artifactManifestFile(join(artifactRoot, path), entry.kind, entry.contentType))
}

export function browserRedactionPaths(probe: BrowserArtifact): string[] {
  return browserArtifactFileEntries(probe)
    .filter((file) => file.manifest.redact)
    .map((file) => file.path)
}

interface BrowserArtifactFileManifestEntry {
  kind: string
  contentType: string
  redact: boolean
}

export interface BrowserArtifactFileManifestMetadata {
  kind: string
  contentType: string
  redaction?: ArtifactManifestFileOptions["redaction"]
}

const BROWSER_ARTIFACT_FILE_MANIFEST: Record<keyof BrowserArtifactFiles, BrowserArtifactFileManifestEntry> = {
  actions: { kind: "browser-actions", contentType: "application/x-ndjson", redact: true },
  editorState: { kind: "browser-editor-state", contentType: "application/json", redact: true },
  editorValidity: { kind: "browser-editor-validity", contentType: "application/json", redact: true },
  validateBlocks: { kind: "browser-editor-validate-blocks", contentType: "application/json", redact: true },
  steps: { kind: "browser-steps", contentType: "application/x-ndjson", redact: true },
  checkpoints: { kind: "browser-checkpoints", contentType: "application/x-ndjson", redact: true },
  console: { kind: "browser-console", contentType: "application/x-ndjson", redact: true },
  errors: { kind: "browser-errors", contentType: "application/x-ndjson", redact: true },
  html: { kind: "browser-html-snapshot", contentType: "text/html; charset=utf-8", redact: true },
  lifecycle: { kind: "browser-lifecycle", contentType: "application/json", redact: true },
  memory: { kind: "browser-memory", contentType: "application/json", redact: true },
  network: { kind: "browser-network", contentType: "application/x-ndjson", redact: true },
  requestCoverage: { kind: "browser-request-coverage", contentType: "application/json", redact: true },
  waterfall: { kind: "browser-waterfall", contentType: "application/json", redact: true },
  websocket: { kind: "browser-websocket", contentType: "application/json", redact: true },
  cpuProfile: { kind: "browser-cpu-profile", contentType: "application/json", redact: true },
  cpuProfileSummary: { kind: "browser-cpu-profile-summary", contentType: "application/json", redact: true },
  requestInitiators: { kind: "browser-request-initiators", contentType: "application/json", redact: true },
  phpProfile: { kind: "browser-php-profile", contentType: "application/json", redact: true },
  performance: { kind: "browser-performance", contentType: "application/json", redact: true },
  review: { kind: "browser-review", contentType: "application/json", redact: true },
  screenshot: { kind: "browser-screenshot", contentType: "image/png", redact: false },
  screenshots: { kind: "browser-screenshot", contentType: "image/png", redact: false },
  video: { kind: "browser-video", contentType: "video/webm", redact: false },
  traces: { kind: "browser-trace", contentType: "application/zip", redact: true },
  domSnapshots: { kind: "browser-dom-snapshot", contentType: "application/json", redact: true },
  verifierResults: { kind: "browser-verifier-result", contentType: "application/json", redact: true },
  actionCorpus: { kind: "browser-action-corpus", contentType: "application/json", redact: true },
  adaptiveExploration: { kind: "browser-adaptive-exploration", contentType: "application/json", redact: true },
  sourceScreenshot: { kind: "browser-visual-source-screenshot", contentType: "image/png", redact: false },
  candidateScreenshot: { kind: "browser-visual-candidate-screenshot", contentType: "image/png", redact: false },
  sourceDomSnapshot: { kind: "browser-visual-source-dom-snapshot", contentType: "application/json", redact: true },
  candidateDomSnapshot: { kind: "browser-visual-candidate-dom-snapshot", contentType: "application/json", redact: true },
  diffScreenshot: { kind: "browser-visual-diff-screenshot", contentType: "image/png", redact: false },
  visualDiff: { kind: "browser-visual-diff", contentType: "application/json", redact: true },
  visualExplanation: { kind: "browser-visual-explanation", contentType: "application/json", redact: true },
  blocksEngineVisualParity: { kind: "blocks-engine-visual-parity-report", contentType: "application/json", redact: true },
  redirectDiagnostics: { kind: "browser-redirect-diagnostics", contentType: "application/json", redact: true },
  wordpressDiagnostics: { kind: "browser-wordpress-diagnostics", contentType: "application/json", redact: true },
  transportFaults: { kind: "browser-transport-faults", contentType: "application/json", redact: true },
  requestRules: { kind: "browser-request-rules", contentType: "application/json", redact: true },
  layoutSweep: { kind: "browser-layout-sweep", contentType: "application/json", redact: true },
  summary: { kind: "browser-summary", contentType: "application/json", redact: true },
}

export function browserArtifactFileManifest(key: keyof BrowserArtifactFiles): BrowserArtifactFileManifestMetadata {
  const entry = BROWSER_ARTIFACT_FILE_MANIFEST[key]
  return {
    kind: entry.kind,
    contentType: entry.contentType,
    ...(entry.redact ? { redaction: { policy: "required", sensitive: true, reason: "Browser artifacts can include page content, URLs, user data, headers, or runtime diagnostics." } } : { redaction: { policy: "none", sensitive: false } }),
  }
}

function browserArtifactFileEntries(probe: BrowserArtifact): Array<{ path: string; manifest: BrowserArtifactFileManifestEntry }> {
  const entries: Array<{ path: string; manifest: BrowserArtifactFileManifestEntry }> = []
  for (const [key, manifest] of Object.entries(BROWSER_ARTIFACT_FILE_MANIFEST) as Array<[keyof BrowserArtifactFiles, BrowserArtifactFileManifestEntry]>) {
    const value = probe.files[key]
    if (Array.isArray(value)) {
      entries.push(...value.map((path) => ({ path, manifest })))
    } else if (typeof value === "string" && value.length > 0) {
      entries.push({ path: value, manifest })
    }
  }
  return entries
}
