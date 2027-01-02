import type { BrowserContext, Page, Response } from "playwright"

/** Most answers kept until the network log takes them. */
const MAX_HELD = 50

/**
 * Keeps the bodies of failed fetch and XHR responses as they arrive.
 *
 * Chromium doesn't finish a `no-store` response until the page reads its body, so Playwright never reports it finished
 * and can't read it. WordPress's REST API answers errors that way, and its editor often looks only at the status.
 * Reading the body before the page gets the response works either way, and the page can still read it.
 */
export class BrowserFailedResponseBodies {
  private readonly held = new Map<string, string[]>()

  constructor(private readonly context: BrowserContext) {}

  async start(page: Page): Promise<void> {
    this.context.on("page", (opened) => void this.watch(opened).catch(() => undefined))
    await this.watch(page)
  }

  /** The body of this response, once. */
  take(response: Response): string | undefined {
    const key = responseKey(response.request().method(), response.url())
    const bodies = this.held.get(key)
    const body = bodies?.shift()
    if (!bodies?.length) this.held.delete(key)
    return body
  }

  private async watch(page: Page): Promise<void> {
    const session = await this.context.newCDPSession(page)
    session.on("Fetch.requestPaused", async ({ requestId, request, responseStatusCode = 0, responseHeaders = [] }) => {
      // A stream may never end, and the page would wait for it.
      const streams = responseHeaders.some(({ name, value }) => name.toLowerCase() === "content-type" && value.includes("event-stream"))
      if (responseStatusCode >= 400 && !streams) {
        await session.send("Fetch.getResponseBody", { requestId }).then(({ body, base64Encoded }) => {
          this.hold(responseKey(request.method, request.url), base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body)
        }).catch(() => undefined)
      }
      await session.send("Fetch.continueRequest", { requestId }).catch(() => undefined)
    })
    await session.send("Fetch.enable", { patterns: [{ requestStage: "Response", resourceType: "Fetch" }, { requestStage: "Response", resourceType: "XHR" }] })
  }

  private hold(key: string, body: string): void {
    this.held.set(key, [...(this.held.get(key) ?? []), body])
    if (this.held.size > MAX_HELD) this.held.delete(this.held.keys().next().value!)
  }
}

const responseKey = (method: string, url: string) => `${method} ${url.split("#", 1)[0]}`
