import { downloadSourceWithRetries, sourceHttpFailure, sourceNetworkFailure } from "@automattic/wp-codebox-core"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

/** The bundled wp-cli build. See patches/README.md for how to bump it. */
export const WP_CLI_PHAR = {
  version: "2.12.0",
  commit: "d2dd0416fa396699c7a1fffd6ae2eb7788819a71",
  sha256: "ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c",
} as const

export const WP_CLI_PHAR_URL = `https://raw.githubusercontent.com/wp-cli/builds/${WP_CLI_PHAR.commit}/phar/wp-cli.phar`
export const WP_CLI_PHAR_URL_ENV = "WP_CODEBOX_WP_CLI_PHAR_URL"
export const BUNDLED_WP_CLI_PHAR_PATH = fileURLToPath(new URL("../wp-cli/wp-cli.phar", import.meta.url))

/** Read by the @wp-playground/blueprints patch when it resolves the pinned phar URL. */
const PHAR_LOADER = Symbol.for("wp-codebox.wp-cli-phar-loader")

/** Serve Playground's injected wp-cli.phar from this process instead of its single-attempt fetch. */
export function installWpCliPharLoader(): void {
  Object.assign(globalThis, { [PHAR_LOADER]: () => loadWpCliPhar() })
}

/** Resolve the phar: explicit override, then the bundled copy, then a verified download of the pin. */
export async function loadWpCliPhar(bundledPath = BUNDLED_WP_CLI_PHAR_PATH): Promise<Uint8Array<ArrayBuffer>> {
  const override = process.env[WP_CLI_PHAR_URL_ENV]
  if (override) {
    // Playground's URL resource also accepts GitHub "blob" page URLs.
    return downloadWpCliPhar(override.replace(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/blob\//, "$1/raw/"))
  }

  let problem: string
  try {
    const bundled = await readFile(bundledPath)
    const digest = sha256(bundled)
    if (digest === WP_CLI_PHAR.sha256) {
      return bundled
    }
    problem = `sha256 mismatch: expected ${WP_CLI_PHAR.sha256}, got ${digest}`
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error)
  }
  console.warn(`[wp-codebox] wp-cli-phar-bundle-unusable: ${bundledPath}: ${problem}; downloading ${WP_CLI_PHAR_URL}`)
  return downloadWpCliPhar(WP_CLI_PHAR_URL, WP_CLI_PHAR.sha256)
}

async function downloadWpCliPhar(url: string, expectedSha256?: string): Promise<Uint8Array<ArrayBuffer>> {
  const phar = await downloadSourceWithRetries("wp-cli.phar", url, async () => {
    let host = new URL(url).hostname
    try {
      const response = await fetch(url)
      host = response.url ? new URL(response.url).hostname : host
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return sourceHttpFailure(response, host)
      }
      return { value: new Uint8Array(await response.arrayBuffer()) }
    } catch (error) {
      return sourceNetworkFailure(error, host)
    }
  })
  const digest = sha256(phar)
  if (expectedSha256 && digest !== expectedSha256) {
    throw new Error(`wp-cli.phar sha256 mismatch for ${url}: expected ${expectedSha256}, got ${digest}`)
  }
  return phar
}

function sha256(contents: Uint8Array): string {
  return createHash("sha256").update(contents).digest("hex")
}
