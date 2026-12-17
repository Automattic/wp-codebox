import { readFile } from "node:fs/promises"
import type { Page } from "playwright"
import { playwrightBrowserChannel } from "./playwright-browser-provenance.js"
import type { ComposePlan } from "./video-compose-plan.js"
import { VideoComposeError, type VideoComposeSpec } from "./video-compose-spec.js"

const assets = new URL("../video-compose-assets/", import.meta.url)
const fonts = { sans: "inter.ttf", serif: "sourceserif4.ttf", mono: "jetbrainsmono.ttf" } as const

type Plate = { kind: "frame"; address: string } | { kind: "caption"; text: string } | { kind: "card"; title: string; subtitle: string }

export async function withComposePlates<T>(spec: VideoComposeSpec, plan: ComposePlan, run: (plate: (content: Plate, path: string) => Promise<void>) => Promise<T>): Promise<T> {
  // Loaded on use: playwright reads the working directory at import, and the package root re-exports compose.
  const { chromium } = await import("playwright")
  const browser = await chromium.launch({ headless: true, channel: playwrightBrowserChannel(), args: ["--disable-background-networking"] }).catch((cause: unknown) => {
    throw new VideoComposeError("chromium-unavailable", "Video compose requires Playwright Chromium. Run npx playwright install chromium (and install its system dependencies).", { cause })
  })
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true, serviceWorkers: "block", viewport: { width: plan.width, height: plan.height }, deviceScaleFactor: 1 })
    const template = new URL("plate.html", assets)
    await context.route("**", (route) => route.request().url() === template.href ? route.continue() : route.abort())
    const page = await context.newPage()
    await page.goto(template.href)
    const font = (await readFile(new URL(fonts[spec.theme.font], assets))).toString("base64")
    await initializePlate(page, spec, plan, font)
    return await run(async (content, path) => {
      // Only this fixed Playwright evaluation runs; page scripts and network are disabled.
      await page.evaluate((data) => {
        const window = document.getElementById("window")!
        const caption = document.getElementById("caption")!
        const card = document.getElementById("card")!
        window.hidden = data.kind !== "frame"
        caption.hidden = data.kind !== "caption"
        card.hidden = data.kind !== "card"
        if (data.kind === "frame") document.getElementById("address")!.textContent = data.address
        if (data.kind === "caption") caption.textContent = data.text
        if (data.kind === "card") {
          card.querySelector("h1")!.textContent = data.title
          const subtitle = card.querySelector("p")!
          subtitle.textContent = data.subtitle
          subtitle.hidden = !data.subtitle
          // Keep long copy on the card, including text with no word breaks.
          const copy = document.getElementById("copy")!
          const unit = Math.min(innerWidth, innerHeight)
          for (let scale = 1; scale >= 0.45; scale *= 0.9) {
            card.style.setProperty("--title-size", `${unit * 0.11 * scale}px`)
            card.style.setProperty("--subtitle-size", `${unit * 0.047 * scale}px`)
            if (copy.offsetHeight <= card.clientHeight) break
          }
        }
      }, content)
      const options = { path, omitBackground: true, animations: "disabled" as const }
      if (content.kind === "caption") await page.locator("#caption").screenshot(options)
      else await page.screenshot(options)
    })
  } finally {
    await browser.close()
  }
}

async function initializePlate(page: Page, spec: VideoComposeSpec, plan: ComposePlan, font: string) {
  const { width, height, window } = plan
  await page.evaluate(async ({ theme, frame, window, unit, font }) => {
    const face = await new FontFace("Compose", `url(data:font/ttf;base64,${font})`, { weight: "100 900" }).load()
    document.fonts.add(face)
    const style = document.body.style
    style.setProperty("--background", theme.background)
    style.setProperty("--ink", theme.text)
    style.setProperty("--accent", theme.accent)
    style.setProperty("--chrome", `${window.chrome}px`)
    style.setProperty("--shadow", frame.style !== "none" && frame.shadow ? `0 ${unit * 0.014}px ${unit * 0.035}px #000a` : "0 0 transparent")
    style.setProperty("--caption-size", `${Math.max(14, unit * 0.046)}px`)
    const box = document.getElementById("window")!
    box.style.left = `${window.x}px`
    box.style.top = `${window.y - window.chrome}px`
    box.style.width = `${window.w}px`
    box.style.height = `${window.h + window.chrome}px`
    box.style.borderRadius = `${frame.style === "none" ? 0 : frame.radius}px`
    document.getElementById("chrome")!.hidden = frame.style !== "browser"
    document.getElementById("chrome")!.style.fontSize = `${window.chrome * 0.65}px`
  }, { theme: spec.theme, frame: spec.frame, window, unit: Math.min(width, height), font })
}
