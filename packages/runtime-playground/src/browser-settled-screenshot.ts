import { writeFile } from "node:fs/promises"
import type { Page, PageScreenshotOptions } from "playwright"

const SETTLE_TIMEOUT_MS = 3_000
const FRAME_INTERVAL_MS = 120

/**
 * Takes a screenshot once the page has stopped moving: no finite CSS animation or transition is running, and two
 * frames in a row are the same. Without this, a menu caught as it fades in looks as if what is behind it is on top.
 *
 * @returns Whether the page settled. A page that never stops, such as one with a spinner, is captured as it is.
 */
export async function writeSettledScreenshot(page: Page, path: string, options: Omit<PageScreenshotOptions, "path"> = {}): Promise<boolean> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS
  let settled = false
  let image: Buffer | undefined
  while (!settled) {
    const moving = await hasRunningAnimations(page)
    const next = await page.screenshot(options)
    settled = !moving && image !== undefined && image.equals(next)
    image = next
    if (settled || Date.now() >= deadline) break
    await page.waitForTimeout(FRAME_INTERVAL_MS)
  }
  await writeFile(path, image as Buffer)
  return settled
}

/** Whether any frame has an animation that will end. Endless ones, such as spinners, would never finish. */
async function hasRunningAnimations(page: Page): Promise<boolean> {
  const frames = await Promise.all(page.frames().map((frame) => frame.evaluate(() => document.getAnimations().some((animation) => (
    (animation.playState === "running" || animation.pending) && Number.isFinite(Number(animation.effect?.getComputedTiming().endTime))
  ))).catch(() => false)))
  return frames.includes(true)
}
