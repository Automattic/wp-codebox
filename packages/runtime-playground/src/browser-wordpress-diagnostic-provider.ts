import { randomBytes } from "node:crypto"
import { browserWordPressDiagnosticsArtifact, browserWordPressDiagnosticsLogPath, installBrowserWordPressDiagnostics } from "./browser-probe-support.js"
import type { BrowserProbeDiagnosticProvider } from "./browser-probe-runner.js"

export function browserWordPressDiagnosticProvider(isolate = false): BrowserProbeDiagnosticProvider {
  return {
    id: "wordpress",
    async setup({ runPlaygroundCommand, server, page, cookieUrls }) {
      if (!isolate) return installBrowserWordPressDiagnostics(runPlaygroundCommand, server)
      // Scope the PHP log to this browser context, even for probes of the same URL.
      const probeId = randomBytes(16).toString("hex")
      await page.context().addCookies(cookieUrls.map((url) => ({ name: "wp_codebox_browser_probe", value: probeId, url, httpOnly: true })))
      return await installBrowserWordPressDiagnostics(runPlaygroundCommand, server, probeId) ? probeId : false
    },
    async collect({ artifactPath, network, server, setupResult }) {
      const probeId = typeof setupResult === "string" ? setupResult : undefined
      const artifact = await browserWordPressDiagnosticsArtifact({
        artifactPath,
        network,
        ready: setupResult === true || probeId !== undefined,
        server,
        probeId,
      }).finally(async () => {
        if (probeId) await Promise.resolve().then(() => server.playground.unlink?.(browserWordPressDiagnosticsLogPath(probeId))).catch(() => undefined)
      })
      if (!artifact) {
        return undefined
      }

      return {
        key: "wordpressDiagnostics",
        fileName: "wordpress-diagnostics.json",
        artifact,
        summary: artifact.summary,
      }
    },
  }
}
