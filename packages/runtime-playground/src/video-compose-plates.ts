import { readFile } from "node:fs/promises"
import type { Page } from "playwright"
import { playwrightBrowserChannel } from "./playwright-browser-provenance.js"
import type { ComposePlan } from "./video-compose-plan.js"
import { VideoComposeError, type VideoComposeCardTemplate, type VideoComposeSpec } from "./video-compose-spec.js"

const assets = new URL("../video-compose-assets/", import.meta.url)
const fonts = { sans: "inter.ttf", serif: "sourceserif4.ttf", mono: "jetbrainsmono.ttf" } as const

type Plate = { kind: "frame"; address: string } | { kind: "caption"; text: string } | { kind: "card"; title: string; subtitle: string }

/** A card rendered frame by frame. An intro fades its copy out over its last frames, so the cut into the page is soft. */
export interface MotionCard {
  template: Exclude<VideoComposeCardTemplate, "title">
  title: string
  subtitle: string
  frames: number
  exit: boolean
}

type RenderPlate = (content: Plate, path: string) => Promise<void>
/** Writes a motion card's frames as `<prefix>00000.png`, `<prefix>00001.png`, and so on. */
type RenderMotion = (card: MotionCard, prefix: string) => Promise<void>

/**
 * @param logo A brand logo data URL from `readComposeLogo()`, shown on motion cards.
 */
export async function withComposePlates<T>(spec: VideoComposeSpec, plan: ComposePlan, run: (plate: RenderPlate, motion: RenderMotion) => Promise<T>, logo?: string): Promise<T> {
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
    const read = async (name: keyof typeof fonts) => (await readFile(new URL(fonts[name], assets))).toString("base64")
    const font = await read(spec.theme.font)
    const titleFont = spec.theme.title_font === spec.theme.font ? font : await read(spec.theme.title_font)
    await initializePlate(page, spec, plan, font, titleFont)
    const motion: RenderMotion = async (card, prefix) => {
      const duration = card.frames * 1000 / plan.fps
      await setUpMotion(page, card, logo)
      try {
        for (let frame = 0; frame < card.frames; frame++) {
          await motionFrame(page, card, frame * 1000 / plan.fps, duration)
          await page.screenshot({ path: `${prefix}${String(frame).padStart(5, "0")}.png` })
        }
      } finally {
        await page.evaluate(() => { document.getElementById("motion")!.hidden = true })
      }
    }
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
    }, motion)
  } finally {
    await browser.close()
  }
}

async function initializePlate(page: Page, spec: VideoComposeSpec, plan: ComposePlan, font: string, titleFont: string) {
  const { width, height, window } = plan
  await page.evaluate(async ({ theme, frame, window, unit, font, titleFont }) => {
    for (const [family, data] of [["Compose", font], ["ComposeTitle", titleFont]]) {
      document.fonts.add(await new FontFace(family, `url(data:font/ttf;base64,${data})`, { weight: "100 900" }).load())
    }
    const style = document.body.style
    style.setProperty("--title-weight", theme.title_weight === "regular" ? "400" : "740")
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
  }, { theme: spec.theme, frame: spec.frame, window, unit: Math.min(width, height), font, titleFont })
}

/** Lays out a motion card at its final state, fits its copy, then hides what the first frame does not show. */
async function setUpMotion(page: Page, card: MotionCard, logo: string | undefined) {
  await page.evaluate(async ({ card, logo }) => {
    for (const id of ["window", "caption", "card"]) document.getElementById(id)!.hidden = true
    const root = document.getElementById("motion")!
    const $ = (id: string) => document.getElementById(`motion-${id}`)!
    root.className = card.template
    root.hidden = false
    const unit = Math.min(innerWidth, innerHeight)
    root.style.setProperty("--mark-size", `${unit * 0.07}px`)
    root.style.setProperty("--logo-size", `${unit * 0.2}px`)
    const mark = $("mark") as HTMLImageElement
    const big = $("logo") as HTMLImageElement
    mark.hidden = !logo || card.template === "end"
    big.hidden = !logo || card.template !== "end"
    for (const image of [mark, big]) {
      if (!logo || image.hidden) continue
      image.src = logo
      await image.decode().catch(() => { image.hidden = true })
    }
    const show = (id: string, on: boolean) => { $(id).hidden = !on }
    show("bar", card.template === "kinetic")
    show("eyebrow", card.template === "prompt" && card.subtitle !== "")
    show("title", card.template !== "prompt")
    show("prompt", card.template === "prompt")
    show("sub", card.template === "kinetic" && card.subtitle !== "")
    show("cta", card.template === "end" && card.subtitle !== "")
    $("eyebrow").textContent = card.subtitle
    $("sub").textContent = card.subtitle
    $("cta").textContent = card.subtitle
    $("typed").textContent = card.title
    // One span per word, keeping its trailing space, so a kinetic title can rise word by word.
    $("title").replaceChildren(...card.title.split(/(?<=\s)/).map((word) => Object.assign(document.createElement("span"), { textContent: word })))
    // Keep long copy on the card, including text with no word breaks; the prompt box keeps its full height while typing.
    const prompt = $("prompt")
    prompt.style.minHeight = ""
    for (let scale = 1; scale >= 0.4; scale *= 0.9) {
      root.style.setProperty("--title-size", `${unit * 0.11 * scale}px`)
      root.style.setProperty("--subtitle-size", `${unit * 0.047 * scale}px`)
      root.style.setProperty("--prompt-size", `${unit * 0.062 * scale}px`)
      if ($("copy").offsetHeight <= $("stage").clientHeight) break
    }
    prompt.style.minHeight = `${prompt.offsetHeight}px`
  }, { card, logo })
}

/** Sets every motion element to its state at `t` ms. Fixed code: the spec supplies only text, colors and timing. */
async function motionFrame(page: Page, card: MotionCard, t: number, duration: number) {
  await page.evaluate(({ card, t, duration }) => {
    const $ = (id: string) => document.getElementById(`motion-${id}`)!
    const progress = (start: number, length: number) => Math.min(1, Math.max(0, (t - start) / length))
    const out = (x: number) => 1 - (1 - x) ** 3
    // Ease out with a small overshoot, for elements that pop in.
    const back = (x: number) => 1 + 2.2 * (x - 1) ** 3 + 1.2 * (x - 1) ** 2
    // Supporting copy settles at the plate's 86% opacity, like a title card's subtitle.
    const rise = (element: HTMLElement, start: number, length = 520, distance = 0.45, peak = 1) => {
      const x = out(progress(start, length))
      element.style.opacity = String(x * peak)
      element.style.transform = `translateY(${(1 - x) * distance}em)`
    }
    // The glow drifts slowly, so even a held card is never a still frame.
    const drift = t / Math.max(duration, 1)
    const glow = $("glow")
    glow.style.setProperty("--glow-x", `${28 + 14 * drift}%`)
    glow.style.setProperty("--glow-y", `${42 - 8 * drift}%`)
    glow.style.opacity = String(0.35 + 0.65 * out(progress(0, 900)))
    // An intro hands over to the page: its copy fades out over the last 280 ms, keeping the background.
    const exit = card.exit ? 1 - out(progress(duration - 280, 280)) : 1
    $("mark").style.opacity = String(out(progress(150, 500)) * exit)
    $("stage").style.opacity = String(exit)
    if (card.template === "kinetic") {
      $("bar").style.transform = `scaleX(${out(progress(0, 420))})`
      const words = [...$("title").children] as HTMLElement[]
      words.forEach((word, i) => rise(word, 120 + i * 85, 520, 0.5))
      rise($("sub"), 240 + words.length * 85, 520, 0.45, 0.86)
    }
    if (card.template === "prompt") {
      rise($("eyebrow"), 0, 450, 0.45, 0.86)
      rise($("prompt"), 120, 500, 0.3)
      const chars = [...card.title]
      const start = 520
      // Type at a natural pace, but always finish with time left to read the whole prompt and see it sent.
      const end = Math.max(start + 200, Math.min(duration - 700, start + chars.length * 45))
      $("typed").textContent = chars.slice(0, Math.round(chars.length * progress(start, end - start))).join("")
      $("caret").style.opacity = (t >= start && t < end) || Math.floor(t / 530) % 2 === 0 ? "1" : "0"
      const pop = progress(end + 80, 320)
      const press = progress(duration - 420, 160)
      const send = $("send")
      send.style.opacity = String(Math.min(1, pop * 2))
      send.style.transform = `scale(${(pop ? back(pop) : 0) * (1 - 0.12 * Math.sin(Math.PI * press))})`
    }
    if (card.template === "end") {
      const x = out(progress(0, 600))
      const logo = $("logo")
      logo.style.opacity = String(x)
      logo.style.transform = `scale(${0.86 + 0.14 * x})`
      rise($("title"), 260, 560)
      const cta = progress(620, 420)
      $("cta").style.opacity = String(Math.min(1, cta * 1.6))
      $("cta").style.transform = `scale(${cta ? back(cta) : 0.6})`
    }
  }, { card, t, duration })
}
