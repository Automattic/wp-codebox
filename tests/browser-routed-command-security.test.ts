import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"
import test from "node:test"

import type { RuntimeCreateSpec } from "../packages/runtime-core/src/runtime-contracts.js"
import { runBrowserActionsCommand, runBrowserScenarioCommand } from "../packages/runtime-playground/src/browser-actions-runner.js"
import { isBrowserCommandArtifactError } from "../packages/runtime-playground/src/browser-command-artifact-error.js"
import { runBrowserMultiActorScenarioCommand } from "../packages/runtime-playground/src/browser-multi-actor-scenario-runner.js"
import { runBrowserProbeCommand } from "../packages/runtime-playground/src/browser-probe-runner.js"
import { parseEditorPresentationContract, runEditorCanvasProbeCommand, runEditorOpenCommand } from "../packages/runtime-playground/src/editor-command-runners.js"
import { closeHttpServer, listenLocalHttpServer, type PlaygroundCliServer } from "../packages/runtime-playground/src/preview-server.js"
import { withTempDir } from "../scripts/test-kit.js"

const TOKEN = "SENTINEL_ROUTED_COMMAND_TOKEN_2094"
const PUBLIC_URL = `http://routed.test/editor?token=${TOKEN}`
const CANVAS_PRESENTATION_IDENTITY = "a".repeat(64)
const UNRELATED_PRESENTATION_IDENTITY = "b".repeat(64)
const INITIAL_CANVAS_PRESENTATION_IDENTITY = "c".repeat(64)
const REPLACED_CANVAS_PRESENTATION_IDENTITY = "d".repeat(64)
const DELAYED_CANVAS_PRESENTATION_IDENTITY = "e".repeat(64)
const PARENT_CANVAS_PRESENTATION_IDENTITY = "f".repeat(64)
const SLOW_PRESENTATION_IDENTITY = "1".repeat(64)
const PENDING_STYLES_PRESENTATION_IDENTITY = "2".repeat(64)
const GROWING_PRESENTATION_IDENTITIES = ["3".repeat(64), "4".repeat(64)]
const DELAYED_POST_PRESENTATION_IDENTITY = "5".repeat(64)
const EDITOR_PRESENTATION_CONTRACT_MARKER = "WP_CODEBOX_EDITOR_PRESENTATION_CONTRACT:"
const matchedPresentationMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:400px;background:linear-gradient(#123,#abc);color:white;padding:12px}</style><div class="block-editor-block-list__layout">Matched presentation</div>`
const boundedRasterizationFrontendMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:200px;background:#123;color:white;padding:12px}.raster{width:10px;height:10px;background:#a11}</style><div class="block-editor-block-list__layout">Bounded rasterization<div class="raster"></div></div>`
const boundedRasterizationEditorMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:201px;background:#123;color:white;padding:12px}.raster{width:10px;height:10px;background:#1a1}</style><div class="block-editor-block-list__layout">Bounded rasterization<div class="raster"></div></div>`
const majorVisualFrontendMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:200px;background:#123;color:white;padding:12px}</style><div class="block-editor-block-list__layout">Major visual divergence</div>`
const majorVisualEditorMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:200px;background:#fff;color:#111;padding:12px}</style><div class="block-editor-block-list__layout">Major visual divergence</div>`
const majorGeometryFrontendMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:200px;background:#123;color:white;padding:12px}</style><div class="block-editor-block-list__layout">Major geometry divergence</div>`
const majorGeometryEditorMarkup = `<style>html,body{margin:0}.block-editor-block-list__layout{box-sizing:border-box;width:200px;height:205px;background:#123;color:white;padding:12px}</style><div class="block-editor-block-list__layout">Major geometry divergence</div>`
const editorShell = `<!doctype html><script>
globalThis.__name = (value) => value
console.log('normal console text; inspect ${PUBLIC_URL}')
console.log('relative request /api/check?nonce=${TOKEN}; ordinary words remain')
window.wp = {
  blocks: { getBlockTypes: () => [] },
  data: {
    select: (store) => store === 'core/block-editor'
      ? { getBlocks: () => [] }
      : store === 'core/editor'
        ? { getCurrentPostId: () => 1, getCurrentPostType: () => 'post' }
        : {},
    dispatch: () => ({})
  }
}
</script><main>Editor fixture</main>`
const editorHtml = `${editorShell}<iframe name="unrelated" srcdoc="<style>/* blocks-engine-presentation:${UNRELATED_PRESENTATION_IDENTITY} */<\/style>"></iframe><iframe name="editor-canvas" srcdoc="<script>globalThis.__name = (value) => value;setTimeout(() => { const style = document.createElement('style'); style.textContent = '/* blocks-engine-presentation:${CANVAS_PRESENTATION_IDENTITY} */'; document.head.append(style) }, 400)<\/script><div class='block-editor-block-list__layout'><div class='block-editor-block-list__block' data-block='fixture'>Block</div></div>"></iframe>`
const onboardingEditorHtml = `${editorShell}<script>setTimeout(() => document.body.insertAdjacentHTML('afterbegin', '<div class=components-guide>Late guide without controls</div>'), 1000); const fixtureSelect = wp.data.select; wp.data.select = (store) => store === 'core/edit-post' ? { isFeatureActive: () => true } : fixtureSelect(store); wp.data.dispatch = (store) => store === 'core/preferences' ? { set: (scope, feature, value) => { if (scope === 'core/edit-post' && feature === 'welcomeGuide' && value === false) document.querySelector('.components-guide')?.remove() } } : store === 'core/edit-post' ? { toggleFeature: () => { document.body.insertAdjacentHTML('afterbegin', '<div class=components-guide>Retoggled guide</div>') } } : ({})<\/script><iframe name="editor-canvas" srcdoc="<div class='block-editor-block-list__layout'><div class='block-editor-block-list__block' data-block='fixture'>Block</div></div>"></iframe>`
const matchedPresentationEditorHtml = `${editorShell}<iframe name="editor-canvas" style="border:0;width:200px;height:80px" srcdoc="${matchedPresentationMarkup.replaceAll('"', '&quot;')}"></iframe>`
const boundedRasterizationEditorHtml = `${editorShell}<iframe name="editor-canvas" style="border:0;width:200px;height:205px" srcdoc="${boundedRasterizationEditorMarkup.replaceAll('"', '&quot;')}"></iframe>`
const majorVisualEditorHtml = `${editorShell}<iframe name="editor-canvas" style="border:0;width:200px;height:205px" srcdoc="${majorVisualEditorMarkup.replaceAll('"', '&quot;')}"></iframe>`
const majorGeometryEditorHtml = `${editorShell}<iframe name="editor-canvas" style="border:0;width:200px;height:205px" srcdoc="${majorGeometryEditorMarkup.replaceAll('"', '&quot;')}"></iframe>`
const parentCanvasEditorHtml = `${editorShell}<style>/* blocks-engine-presentation:${PARENT_CANVAS_PRESENTATION_IDENTITY} */</style><div class="block-editor-block-list__layout" hidden>Hidden duplicate</div><div class="block-editor-block-list__layout"><div class="block-editor-block-list__block" data-block="fixture">Block</div></div>`
const replacingCanvasEditorHtml = `${editorShell}<iframe name="editor-canvas" srcdoc="<style>/* blocks-engine-presentation:${INITIAL_CANVAS_PRESENTATION_IDENTITY} */<\/style>"></iframe><script>setTimeout(() => { document.querySelector('iframe[name=editor-canvas]').srcdoc = '<style>/* blocks-engine-presentation:${REPLACED_CANVAS_PRESENTATION_IDENTITY} */<\\/style>' }, 150)</script>`
const delayedCanvasEditorHtml = `${editorShell}<div class="block-editor-block-list__layout"><div class="block-editor-block-list__block" data-block="transition">Transition</div></div><script>setTimeout(() => { const iframe = document.createElement('iframe'); iframe.name = 'editor-canvas'; iframe.srcdoc = '<style>/* blocks-engine-presentation:${DELAYED_CANVAS_PRESENTATION_IDENTITY} */<\\/style>'; document.body.append(iframe) }, 300)</script>`
const slowPresentationEditorHtml = `${editorShell}<iframe name="editor-canvas" srcdoc="<script>setTimeout(() => { const style = document.createElement('style'); style.textContent = '/* blocks-engine-presentation:${SLOW_PRESENTATION_IDENTITY} */'; document.head.append(style) }, 3500)<\/script><div class='block-editor-block-list__layout'><div class='block-editor-block-list__block' data-block='slow'>Slow</div></div>"></iframe>`
const pendingStylesEditorHtml = `${editorShell}<iframe name="editor-canvas" srcdoc="<link rel='stylesheet' href='http://127.0.0.1:9/unavailable.css'><style>/* blocks-engine-presentation:${PENDING_STYLES_PRESENTATION_IDENTITY} */<\/style><div class='block-editor-block-list__layout'><div class='block-editor-block-list__block' data-block='pending'>Pending</div></div>"></iframe>`
const delayedPostEditorHtml = `${editorShell}<script>const fixtureSelect = wp.data.select; let currentPostId = null; wp.data.select = (store) => store === 'core/editor' ? { getCurrentPostId: () => currentPostId, getCurrentPostType: () => currentPostId ? 'page' : null } : fixtureSelect(store); setTimeout(() => { currentPostId = 4; const iframe = document.createElement('iframe'); iframe.name = 'editor-canvas'; iframe.srcdoc = "<style>/* blocks-engine-presentation:${DELAYED_POST_PRESENTATION_IDENTITY} */<\\/style><div class='block-editor-block-list__layout'>Hydrated post</div>"; document.body.append(iframe) }, 1500)<\/script>`
const growingPresentationEditorHtml = `${editorShell}<iframe name="editor-canvas" srcdoc="<style>/* blocks-engine-presentation:${GROWING_PRESENTATION_IDENTITIES[0]} */<\/style><script>let identity = 0; setInterval(() => { const style = document.createElement('style'); style.textContent = '/* blocks-engine-presentation:' + (identity++).toString(16).padStart(64, '9') + ' */'; document.head.append(style) }, 100); setTimeout(() => { const style = document.createElement('style'); style.textContent = '/* blocks-engine-presentation:${GROWING_PRESENTATION_IDENTITIES[1]} */'; document.head.append(style) }, 4100)<\/script><div class='block-editor-block-list__layout'><div class='block-editor-block-list__block' data-block='growing'>Growing</div></div>"></iframe>`
const missingPresentationEditorHtml = `${editorShell}<script>const fixtureSelect = wp.data.select; wp.data.select = (store) => store === 'core/editor' ? { getCurrentPostId: () => 2, getCurrentPostType: () => 'post' } : fixtureSelect(store)<\/script><iframe name="editor-canvas" srcdoc="<div class='block-editor-block-list__layout'><div class='block-editor-block-list__block' data-block='missing'>Missing presentation</div></div>"></iframe>`

function editorPresentationContractOutput(value: unknown): string {
  return `${EDITOR_PRESENTATION_CONTRACT_MARKER}${Buffer.from(JSON.stringify(value)).toString("base64")}\n`
}

test("editor presentation contract isolates framed JSON from PHP diagnostics", () => {
  const warning = '<br />\n<b>Warning</b>: Undefined array key "css" in <b>/wordpress/wp-includes/block-editor.php</b> on line <b>123</b><br />\n'
  const value = { identities: GROWING_PRESENTATION_IDENTITIES, complete: true }
  assert.deepEqual(parseEditorPresentationContract(`${warning}${editorPresentationContractOutput(value)}`), value)
  assert.throws(() => parseEditorPresentationContract(warning), /Undefined array key "css"/)
})

test("real browser commands sanitize console, artifacts, stdout, and failure stderr", async () => {
  const httpServer = createServer((request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(request.url?.includes("post=7")
      ? editorHtml
      : request.url?.includes("post=4")
      ? delayedPostEditorHtml
      : request.url?.includes("post=2")
        ? missingPresentationEditorHtml
      : request.url?.startsWith("/wp-admin/post.php")
        ? growingPresentationEditorHtml
      : request.url?.startsWith("/broken")
      ? "<main>Broken editor fixture</main>"
      : request.url?.startsWith("/presentation")
        ? "<!doctype html><main>Deliberately different frontend fixture</main>"
      : request.url?.startsWith("/bounded-rasterization-frontend")
        ? boundedRasterizationFrontendMarkup
      : request.url?.startsWith("/bounded-rasterization-editor")
        ? boundedRasterizationEditorHtml
      : request.url?.startsWith("/major-visual-frontend")
        ? majorVisualFrontendMarkup
      : request.url?.startsWith("/major-visual-editor")
        ? majorVisualEditorHtml
      : request.url?.startsWith("/major-geometry-frontend")
        ? majorGeometryFrontendMarkup
      : request.url?.startsWith("/major-geometry-editor")
        ? majorGeometryEditorHtml
      : request.url?.startsWith("/matched-frontend")
        ? `<!doctype html>${matchedPresentationMarkup}`
      : request.url?.startsWith("/matched-editor")
        ? matchedPresentationEditorHtml
      : request.url?.startsWith("/onboarding-editor")
        ? onboardingEditorHtml
      : request.url?.startsWith("/parent-canvas")
        ? parentCanvasEditorHtml
        : request.url?.startsWith("/replacing-canvas")
          ? replacingCanvasEditorHtml
          : request.url?.startsWith("/delayed-canvas")
            ? delayedCanvasEditorHtml
            : request.url?.startsWith("/slow-presentation")
              ? slowPresentationEditorHtml
              : request.url?.startsWith("/pending-styles")
                ? pendingStylesEditorHtml
                : request.url?.startsWith("/ready-without-presentation")
                  ? editorShell
                  : editorHtml)
  })
  const serverUrl = await listenLocalHttpServer(httpServer)
  const server = { serverUrl, playground: {} } as PlaygroundCliServer
  const runtimeSpec = { environment: { blueprint: {} } } as RuntimeCreateSpec
  const actorRuntimeSpec = {
    environment: { blueprint: {} },
    metadata: {
      recipe: {
        inputs: {
          fixtureUsers: [{ name: "author", username: "fixture-author", role: "author", userId: 1 }],
          userSessions: [{ name: "author-session", user: "author" }],
        },
      },
    },
  } as RuntimeCreateSpec
  let editorCanvasAuthCalls = 0
  const runPlaygroundCommand = async (command: string) => {
    if (command === "wordpress.editor-canvas-probe.auth") editorCanvasAuthCalls += 1
    return {
      text: command === "wordpress.editor-open.capture-presentation-contract"
      ? editorPresentationContractOutput({ identities: GROWING_PRESENTATION_IDENTITIES, complete: true })
      : command === "wordpress.editor-canvas-probe.resolve-front-page"
        ? "7"
        : "[]",
      exitCode: 0,
    }
  }

  try {
    await withTempDir("wp-codebox-real-browser-actions-security-", async (artifactRoot) => {
      const result = await runBrowserActionsCommand({
        artifactRoot,
        plan: { initialUrl: PUBLIC_URL, steps: [], capture: new Set(["steps", "network", "console"]), stepTimeoutMs: 5_000, totalTimeoutMs: 15_000, networkSettleTimeoutMs: 500, maxDomSnapshotElements: 50 },
        runtimeSpec,
        server,
        spec: { command: "wordpress.browser-actions", args: ["route-host=routed.test"] },
      })
      await assertCommandSurfacesSafe(result, artifactRoot, ["files/browser/action-summary.json", "files/browser/network.jsonl", "files/browser/console.jsonl"])
    })

    await withTempDir("wp-codebox-real-editor-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=${PUBLIC_URL}`, "route-host=routed.test", "capture=steps,errors,console", "wait-timeout=5s"] },
      })
      await assertCommandSurfacesSafe(result, artifactRoot, ["files/browser/editor-summary.json", "files/browser/editor-steps.jsonl", "files/browser/editor-console.jsonl"])
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { iframeCount: number; generatedPresentationIdentities: string[] } } }
      assert.deepEqual(output.summary.editorPresentation, {
        schema: "wp-codebox/editor-presentation/v1",
        canvasDocumentType: "iframe",
        iframeCount: 1,
        iframeStylesheetUrlCount: 0,
        iframeStylesheetUrls: [],
        generatedPresentationIdentityCount: 1,
        generatedPresentationIdentities: [CANVAS_PRESENTATION_IDENTITY],
        idleCanvas: { schema: "wp-codebox/editor-idle-canvas/v1", status: "captured", onboardingModalCount: 0 },
        matchedRendering: { schema: "wp-codebox/editor-presentation-match/v1", status: "unavailable", diagnostic: "presentation-url was not supplied" },
      })
    })

    await withTempDir("wp-codebox-editor-presentation-match-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=${PUBLIC_URL}`, "presentation-url=/presentation", "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { matchedRendering: { status: string; frontendScreenshot: string; editorScreenshot: string; diffScreenshot: string; equivalentCanvasWidths: boolean; majorGeometryDrift: boolean; majorVisualDivergence: boolean; unreadableContent: boolean; hiddenContent: boolean; unresolvedAssetCount: number } } } }
      const { geometry, comparison, ...matchedRendering } = output.summary.editorPresentation.matchedRendering as typeof output.summary.editorPresentation.matchedRendering & { comparison: Record<string, number>; geometry: { frontend: { childCount: number }; liveEditor: { childCount: number }; isolatedEditor: { childCount: number } } }
      assert.deepEqual(matchedRendering, {
        schema: "wp-codebox/editor-presentation-match/v1",
        status: "failed",
        equivalentCanvasWidths: true,
        majorGeometryDrift: false,
        majorVisualDivergence: true,
        unreadableContent: false,
        hiddenContent: false,
        unresolvedAssetCount: 0,
        frontendScreenshot: "files/browser/presentation-frontend.png",
        editorScreenshot: "files/browser/presentation-editor.png",
        diffScreenshot: "files/browser/presentation-diff.png",
      })
      assert.deepEqual(Object.keys(comparison).sort(), ["dimensionDeltaPixels", "dimensionDeltaRatio", "dimensionDriftThreshold", "mismatchPixels", "mismatchRatio", "overlapMismatchPixels", "overlapMismatchRatio", "overlapMismatchThreshold", "overlapPixels", "pixelThreshold", "totalPixels"].sort())
      assert.equal(comparison.pixelThreshold, 0.02)
      assert.equal(comparison.overlapMismatchThreshold, 0.1)
      assert.equal(comparison.dimensionDriftThreshold, 0.01)
      assert.equal(geometry.frontend.childCount, 1)
      assert.equal(geometry.liveEditor.childCount, 1)
      assert.equal(geometry.isolatedEditor.childCount, 1)
      await assertCommandSurfacesSafe(result, artifactRoot, ["files/browser/presentation-frontend.png", "files/browser/presentation-editor.png", "files/browser/presentation-diff.png"])
    })

    await withTempDir("wp-codebox-editor-presentation-iframe-viewport-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: ["url=http://routed.test/matched-editor", "presentation-url=/matched-frontend", "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { matchedRendering: { status: string } } } }
      assert.equal(output.summary.editorPresentation.matchedRendering.status, "passed")
    })

    await withTempDir("wp-codebox-editor-presentation-thresholds-", async (artifactRoot) => {
      const runPresentation = async (url: string, presentationUrl: string) => {
        const result = await runEditorOpenCommand({
          artifactRoot,
          runPlaygroundCommand,
          runtimeSpec,
          server,
          spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/${url}`, `presentation-url=/${presentationUrl}`, "presentation-frontend-selector=.block-editor-block-list__layout", "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
        })
        return (JSON.parse(result.output) as { summary: { editorPresentation: { matchedRendering: { status: string; majorGeometryDrift: boolean; majorVisualDivergence: boolean; comparison: { overlapMismatchRatio: number; dimensionDeltaRatio: number } } } } }).summary.editorPresentation.matchedRendering
      }

      const boundedRasterization = await runPresentation("bounded-rasterization-editor", "bounded-rasterization-frontend")
      assert.equal(boundedRasterization.status, "passed")
      assert.equal(boundedRasterization.majorGeometryDrift, false)
      assert.equal(boundedRasterization.majorVisualDivergence, false)
      assert.ok(boundedRasterization.comparison.dimensionDeltaRatio > 0 && boundedRasterization.comparison.dimensionDeltaRatio < 0.01, JSON.stringify(boundedRasterization.comparison))
      assert.ok(boundedRasterization.comparison.overlapMismatchRatio > 0 && boundedRasterization.comparison.overlapMismatchRatio < 0.1)

      const majorVisual = await runPresentation("major-visual-editor", "major-visual-frontend")
      assert.equal(majorVisual.status, "failed")
      assert.equal(majorVisual.majorGeometryDrift, false)
      assert.equal(majorVisual.majorVisualDivergence, true)

      const majorGeometry = await runPresentation("major-geometry-editor", "major-geometry-frontend")
      assert.equal(majorGeometry.status, "failed")
      assert.equal(majorGeometry.majorGeometryDrift, true)
      assert.equal(majorGeometry.majorVisualDivergence, false)
      assert.ok(majorGeometry.comparison.dimensionDeltaRatio > 0.01)
    })

    await withTempDir("wp-codebox-editor-onboarding-preference-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: ["url=http://routed.test/onboarding-editor", "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { idleCanvas: { onboardingModalCount: number } } } }
      assert.equal(output.summary.editorPresentation.idleCanvas.onboardingModalCount, 0)
    })

    await withTempDir("wp-codebox-real-editor-parent-canvas-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/parent-canvas?token=${TOKEN}`, "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { canvasDocumentType: string; iframeCount: number; generatedPresentationIdentities: string[] } } }
      assert.equal(output.summary.editorPresentation.canvasDocumentType, "parent")
      assert.equal(output.summary.editorPresentation.iframeCount, 0)
      assert.deepEqual(output.summary.editorPresentation.generatedPresentationIdentities, [PARENT_CANVAS_PRESENTATION_IDENTITY])
    })

    await withTempDir("wp-codebox-real-editor-replacing-canvas-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/replacing-canvas?token=${TOKEN}`, "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { generatedPresentationIdentities: string[] } } }
      assert.deepEqual(output.summary.editorPresentation.generatedPresentationIdentities, [REPLACED_CANVAS_PRESENTATION_IDENTITY])
    })

    await withTempDir("wp-codebox-real-editor-delayed-canvas-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/delayed-canvas?token=${TOKEN}`, "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { generatedPresentationIdentities: string[] } } }
      assert.deepEqual(output.summary.editorPresentation.generatedPresentationIdentities, [DELAYED_CANVAS_PRESENTATION_IDENTITY])
    })

    await withTempDir("wp-codebox-real-editor-slow-presentation-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/slow-presentation?token=${TOKEN}`, "route-host=routed.test", "capture=steps", "wait-timeout=6s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { generatedPresentationIdentities: string[] } } }
      assert.deepEqual(output.summary.editorPresentation.generatedPresentationIdentities, [SLOW_PRESENTATION_IDENTITY])
    })

    await withTempDir("wp-codebox-real-editor-pending-styles-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/pending-styles?token=${TOKEN}`, "route-host=routed.test", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { generatedPresentationIdentities: string[] } } }
      assert.deepEqual(output.summary.editorPresentation.generatedPresentationIdentities, [PENDING_STYLES_PRESENTATION_IDENTITY])
    })

    await withTempDir("wp-codebox-real-editor-delayed-post-readiness-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand: async (command) => ({
          text: command.includes("capture-presentation-contract")
            ? editorPresentationContractOutput({ identities: [DELAYED_POST_PRESENTATION_IDENTITY], complete: true })
            : "[]",
          exitCode: 0,
        }),
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: ["post-id=4", "post-type=page", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorReadiness: { postId: number }; editorPresentation: { generatedPresentationIdentities: string[]; expectedGeneratedPresentationIdentities: string[]; expectedGeneratedPresentationIdentitiesComplete: boolean } } }
      assert.equal(output.summary.editorReadiness.postId, 4)
      assert.deepEqual(output.summary.editorPresentation.generatedPresentationIdentities, [DELAYED_POST_PRESENTATION_IDENTITY])
      assert.deepEqual(output.summary.editorPresentation.expectedGeneratedPresentationIdentities, [DELAYED_POST_PRESENTATION_IDENTITY])
      assert.equal(output.summary.editorPresentation.expectedGeneratedPresentationIdentitiesComplete, true)
    })

    await withTempDir("wp-codebox-editor-presentation-required-missing-", async (artifactRoot) => {
      await assert.rejects(
        () => runEditorOpenCommand({
          artifactRoot,
          runPlaygroundCommand: async (command) => ({
            text: command.includes("capture-presentation-contract")
              ? editorPresentationContractOutput({ identities: [DELAYED_POST_PRESENTATION_IDENTITY], complete: true })
              : "[]",
            exitCode: 0,
          }),
          runtimeSpec,
          server,
          spec: { command: "wordpress.editor-open", args: ["post-id=2", "capture=steps,errors", "wait-timeout=250ms"] },
        }),
        (error: unknown) => {
          assert.equal(isBrowserCommandArtifactError(error), true)
          assert.match(String(error), /reached semantic editor readiness but could not capture required editor presentation evidence within 250ms/)
          assert.match(String(error), /Ensure the editor canvas is attached and its presentation styles have loaded before retrying/)
          return true
        },
      )
    })

    await withTempDir("wp-codebox-editor-ready-without-presentation-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: ["url=http://routed.test/ready-without-presentation", "route-host=routed.test", "capture=steps", "wait-timeout=250ms"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorReadiness: unknown; editorPresentation?: unknown } }
      assert.ok(output.summary.editorReadiness)
      assert.equal(output.summary.editorPresentation, undefined)
    })

    await withTempDir("wp-codebox-real-editor-growing-presentation-security-", async (artifactRoot) => {
      const result = await runEditorOpenCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-open", args: ["post-id=1", "capture=steps", "wait-timeout=5s"] },
      })
      const output = JSON.parse(result.output) as { summary: { editorPresentation: { generatedPresentationIdentities: string[]; expectedGeneratedPresentationIdentities: string[]; expectedGeneratedPresentationIdentitiesComplete: boolean } } }
      assert.deepEqual(output.summary.editorPresentation.expectedGeneratedPresentationIdentities, GROWING_PRESENTATION_IDENTITIES)
      assert.equal(output.summary.editorPresentation.expectedGeneratedPresentationIdentitiesComplete, true)
      assert.equal(GROWING_PRESENTATION_IDENTITIES.every((identity) => output.summary.editorPresentation.generatedPresentationIdentities.includes(identity)), true)
    })

    await withTempDir("wp-codebox-real-editor-canvas-security-", async (artifactRoot) => {
      const result = await runEditorCanvasProbeCommand({
        artifactRoot,
        runPlaygroundCommand,
        runtimeSpec,
        server,
        spec: { command: "wordpress.editor-canvas-probe", args: ["target=front-page", "route-host=routed.test", "timeout=5s"] },
      })
      await assertCommandSurfacesSafe(result, artifactRoot, ["files/browser/editor-canvas-summary.json"])
      assert.equal(editorCanvasAuthCalls, 1)
    })

    await withTempDir("wp-codebox-real-multi-actor-security-", async (artifactRoot) => {
      const result = await runBrowserMultiActorScenarioCommand({
        artifactRoot,
        runtimeSpec: actorRuntimeSpec,
        runPlaygroundCommand,
        scenario: {
          schema: "wp-codebox/browser-multi-actor-scenario/v1",
          seed: "route-security",
          url: `${serverUrl}/editor?token=${TOKEN}`,
          actors: [{ name: "author", userSession: "author-session" }],
          actions: [],
          browserArgs: [],
          captures: ["steps", "network", "console"],
          environment: {},
        },
        server,
      })
      await assertCommandSurfacesSafe(result, artifactRoot, ["files/browser/multi-actor-scenario-summary.json", "files/browser/multi-actor-network.json", "files/browser/author-console.jsonl"])
    })

    await withTempDir("wp-codebox-real-scenario-security-", async (artifactRoot) => {
      const result = await runBrowserScenarioCommand({
        artifactRoot,
        runtimeSpec,
        server,
        spec: { command: "wordpress.browser-scenario", args: [`scenario-json=${JSON.stringify({ url: PUBLIC_URL, captures: ["console", "network"] })}`, "route-host=routed.test"] },
      })
      await assertCommandSurfacesSafe(result, artifactRoot, ["files/browser/scenario-summary.json", "files/browser/console.jsonl"])
    })

    await assertFailingCommandStderrSafe("actions", async (artifactRoot) => runBrowserActionsCommand({
      artifactRoot,
      plan: { initialUrl: PUBLIC_URL, steps: [{ kind: "click", selector: "#missing" }], capture: new Set(["errors"]), stepTimeoutMs: 250, totalTimeoutMs: 5_000, networkSettleTimeoutMs: 100, maxDomSnapshotElements: 20 },
      runtimeSpec,
      server,
      spec: { command: "wordpress.browser-actions", args: ["route-host=routed.test"] },
    }))
    await assertFailingCommandStderrSafe("scenario", async (artifactRoot) => runBrowserScenarioCommand({
      artifactRoot,
      runtimeSpec,
      server,
      spec: { command: "wordpress.browser-scenario", args: [`scenario-json=${JSON.stringify({ url: PUBLIC_URL, captures: ["errors"], steps: [{ kind: "click", selector: "#missing" }], stepTimeout: "250ms", timeout: "5s" })}`, "route-host=routed.test"] },
    }))
    await assertFailingCommandStderrSafe("editor", async (artifactRoot) => runEditorOpenCommand({
      artifactRoot,
      runPlaygroundCommand,
      runtimeSpec,
      server,
      spec: { command: "wordpress.editor-open", args: [`url=http://routed.test/broken?token=${TOKEN}`, "route-host=routed.test", "capture=errors", "wait-timeout=250ms"] },
    }))
    await assertFailingCommandStderrSafe("multi-actor", async (artifactRoot) => runBrowserMultiActorScenarioCommand({
      artifactRoot,
      runtimeSpec: actorRuntimeSpec,
      runPlaygroundCommand,
      scenario: {
        schema: "wp-codebox/browser-multi-actor-scenario/v1",
        seed: "route-security-failure",
        url: `${serverUrl}/editor?token=${TOKEN}`,
        actors: [{ name: "author", userSession: "author-session" }],
        actions: [{ id: "missing-click", actor: "author", step: { kind: "click", selector: "#missing" } }],
        browserArgs: [],
        captures: ["errors"],
        environment: {},
        stepTimeoutMs: 250,
      },
      server,
    }))

    const controller = new AbortController()
    controller.abort()
    await assertFailingCommandStderrSafe("cancelled-probe", async (artifactRoot) => runBrowserProbeCommand({
      abortSignal: controller.signal,
      artifactRoot,
      plan: { url: PUBLIC_URL, capture: new Set(["errors", "network"]), waitFor: "domcontentloaded", durationMs: 0, requestedContext: {}, routeHostDrain: "required", failFast: false, stallTimeoutMs: 0, wallTimeoutMs: 5_000, lifecycleSelectors: [], assertions: [] },
      runtimeSpec,
      server,
      spec: { command: "wordpress.browser-probe", args: ["route-host=routed.test"] },
    }), true)
    await assertFailingCommandStderrSafe("final-checkpoint-lifecycle-probe", async (artifactRoot) => runBrowserProbeCommand({
      artifactRoot,
      plan: {
        url: PUBLIC_URL,
        capture: new Set(["errors", "memory"]),
        waitFor: "domcontentloaded",
        durationMs: 0,
        requestedContext: {},
        script: `Object.defineProperty(window, 'performance', { value: null }); Document.prototype.querySelectorAll = () => { throw new Error('lifecycle ${PUBLIC_URL}') }`,
        routeHostDrain: "required",
        failFast: false,
        stallTimeoutMs: 0,
        wallTimeoutMs: 5_000,
        lifecycleSelectors: ["body"],
        assertions: [],
      },
      runtimeSpec,
      server,
      spec: { command: "wordpress.browser-probe", args: ["route-host=routed.test"] },
    }), true)
  } finally {
    await closeHttpServer(httpServer)
  }
})

async function assertCommandSurfacesSafe(result: { artifact: unknown; output: string }, artifactRoot: string, files: string[]): Promise<void> {
  const surfaces: Record<string, string> = {
    artifact: JSON.stringify(result.artifact),
    stdout: result.output,
  }
  for (const file of files) surfaces[file] = await readFile(join(artifactRoot, file), "utf8")
  for (const [surface, contents] of Object.entries(surfaces)) {
    assert.doesNotMatch(contents, new RegExp(TOKEN), `${surface} leaked the synthetic token`)
  }
  for (const [surface, contents] of Object.entries(surfaces).filter(([surface]) => surface.includes("console"))) {
    assert.match(contents, /normal console text/, `${surface} over-redacted ordinary console text`)
  }
  assert.match(JSON.stringify(surfaces), /\[redacted\]/)
}

async function assertFailingCommandStderrSafe(name: string, run: (artifactRoot: string) => Promise<unknown>, requireArtifact = false): Promise<void> {
  await withTempDir(`wp-codebox-${name}-failure-security-`, async (artifactRoot) => {
    let failure: unknown
    try {
      await run(artifactRoot)
    } catch (error) {
      failure = error
    }
    assert(failure instanceof Error, `${name} should fail`)
    assert.doesNotMatch(`${failure.message}\n${failure.stack}`, new RegExp(TOKEN), `${name} stderr leaked the synthetic token`)
    if (isBrowserCommandArtifactError(failure)) {
      assert.doesNotMatch(JSON.stringify((failure as { artifact: unknown }).artifact), new RegExp(TOKEN))
    }
    if (requireArtifact) {
      assert.equal(isBrowserCommandArtifactError(failure), true, `${name} should retain a reviewer-safe artifact`)
      await readFile(join(artifactRoot, "files/browser/summary.json"), "utf8")
    }
  })
}
