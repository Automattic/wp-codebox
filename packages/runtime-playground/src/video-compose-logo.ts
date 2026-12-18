import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { VideoComposeError } from "./video-compose-spec.js"

const LOGO_LIMIT = 512 * 1024

/**
 * Reads a brand logo for motion cards as a data URL. Only PNG and SVG are accepted. The plate shows it in an
 * `<img>`, where an SVG cannot run scripts or load anything, and its CSP allows only `data:` images.
 */
export async function readComposeLogo(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((cause: unknown) => {
    throw new VideoComposeError("invalid-input", "Could not open the logo.", { cause })
  })
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new VideoComposeError("invalid-input", "The logo must be a regular file.")
    if (metadata.size > LOGO_LIMIT) throw new VideoComposeError("invalid-input", "The logo must be at most 512 KB.")
    const read = await file.read({ buffer: Buffer.alloc(LOGO_LIMIT + 1), length: LOGO_LIMIT + 1, position: 0 })
    if (read.bytesRead > LOGO_LIMIT) throw new VideoComposeError("invalid-input", "The logo must be at most 512 KB.")
    const bytes = read.buffer.subarray(0, read.bytesRead)
    if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return `data:image/png;base64,${bytes.toString("base64")}`
    if (isSvg(bytes)) return `data:image/svg+xml;base64,${bytes.toString("base64")}`
    throw new VideoComposeError("invalid-input", "The logo must be a PNG or SVG file.")
  } finally {
    await file.close()
  }
}

function isSvg(bytes: Buffer): boolean {
  let markup: string
  try { markup = new TextDecoder("utf-8", { fatal: true }).decode(bytes) }
  catch { return false }
  // The root element must be <svg>, after an optional XML declaration, comments, a plain doctype, and whitespace.
  const head = markup.replace(/^\uFEFF/, "").replace(/^\s*(?:(?:<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE svg[^>[]*>)\s*)*/, "")
  return /^<svg[\s>]/.test(head)
}
