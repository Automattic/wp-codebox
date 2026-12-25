import { setTimeout as delay } from "node:timers/promises"

export const SOURCE_RETRY_DELAY_MS_ENV = "WP_CODEBOX_SOURCE_RETRY_DELAY_MS"
export const MAX_SOURCE_DOWNLOAD_ATTEMPTS = 4
export const MAX_SOURCE_RETRY_DELAY_MS = 30_000

const DEFAULT_SOURCE_RETRY_DELAY_MS = 1000

export type SourceDownloadAttempt<T> =
  | { value: T }
  | { failure: string; host: string; retryable: boolean; retryAfter?: string | null }

/**
 * Repeat an attempt while it reports a retryable failure. Errors thrown by the
 * attempt are policy or integrity violations and are never retried.
 */
export async function downloadSourceWithRetries<T>(label: string, url: string, attemptDownload: () => Promise<SourceDownloadAttempt<T>>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await attemptDownload()
    if ("value" in result) {
      return result.value
    }
    if (!result.retryable || attempt >= MAX_SOURCE_DOWNLOAD_ATTEMPTS) {
      throw new Error(`Failed to download ${label} ${url}: ${result.failure} (after ${attempt} ${attempt === 1 ? "attempt" : "attempts"}, final host ${result.host})`)
    }
    await delay(sourceRetryDelayMs(attempt, result.retryAfter))
  }
}

export function sourceHttpFailure(response: Response, host: string): SourceDownloadAttempt<never> {
  return { failure: `HTTP ${response.status}`, host, retryable: response.status === 429 || response.status >= 500, retryAfter: response.headers.get("retry-after") }
}

export function sourceNetworkFailure(error: unknown, host: string): SourceDownloadAttempt<never> {
  const { message, cause } = error instanceof Error ? error : { message: String(error), cause: undefined }
  const code = cause && typeof cause === "object" && "code" in cause ? ` (${String(cause.code)})` : ""
  // Fetch errors can quote the redirect target, whose query string may be signed.
  return { failure: `network error: ${message.replace(/(https?:\/\/[^\s?]+)\?\S*/gi, "$1")}${code}`, host, retryable: true }
}

/** Delay after a failed attempt (1-based): exponential, raised by Retry-After, always capped. */
export function sourceRetryDelayMs(attempt: number, retryAfter: string | null = null, now = Date.now()): number {
  const configured = Number(process.env[SOURCE_RETRY_DELAY_MS_ENV] ?? "")
  const initial = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_SOURCE_RETRY_DELAY_MS
  return Math.min(Math.max(initial * 2 ** (attempt - 1), retryAfterMs(retryAfter, now)), MAX_SOURCE_RETRY_DELAY_MS)
}

function retryAfterMs(value: string | null, now: number): number {
  const header = value?.trim() ?? ""
  const delayMs = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  return Number.isNaN(delayMs) ? 0 : delayMs
}
