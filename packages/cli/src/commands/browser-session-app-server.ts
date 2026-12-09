import { spawn } from "node:child_process"
import { mkdir, open } from "node:fs/promises"
import { get as httpGet } from "node:http"
import { get as httpsGet } from "node:https"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export interface ServeOptions {
  argv: [string, ...string[]]
  readyUrl: string
  readyTimeoutMs: number
  cwd?: string
  env: Record<string, string>
}

export interface AppServerRecord {
  pid?: number
  argv: string[]
  logPath: string
  state: "starting" | "ready" | "exited"
  exitCode: number | null
  signal: NodeJS.Signals | null
}

const GRACE_MS = 5_000
const LOG_TAIL_BYTES = 4_096
const POLL_INTERVAL_MS = 100

export async function startAppServer(options: ServeOptions, artifactsDirectory: string, shutdown: AbortSignal) {
  await mkdir(artifactsDirectory, { recursive: true })
  const logPath = join(artifactsDirectory, "serve.log")
  const log = await open(logPath, "w", 0o600)
  try {
    shutdown.throwIfAborted()
    const child = spawn(options.argv[0], options.argv.slice(1), {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      shell: false,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
    })
    const state: AppServerRecord = { pid: child.pid, argv: options.argv, logPath, state: "starting", exitCode: null, signal: null }
    const ended = new AbortController()
    let spawnError: Error | undefined
    const exited = new Promise<void>((resolveExit) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        Object.assign(state, { state: "exited", exitCode: code, signal })
        ended.abort()
        resolveExit()
      }
      child.once("exit", finish)
      child.once("error", (error) => {
        spawnError = error
        finish(null, null)
      })
    })

    const failure = async (code: string, message: string) => {
      const tail = await logTail(logPath).catch(() => "")
      return Object.assign(new Error(`${message}${tail ? `\nLast output from ${logPath}:\n${tail}` : ""}`), { code })
    }
    const checkRunning = async () => {
      if (spawnError) throw await failure("serve-spawn-failed", `Could not start app server: ${spawnError.message}`)
      if (ended.signal.aborted) throw await failure("serve-exited", `App server exited (${state.signal ?? `code ${state.exitCode}`}) before the session opened.`)
      shutdown.throwIfAborted()
    }
    const waitUntilReady = async () => {
      const stopPolling = AbortSignal.any([shutdown, ended.signal])
      const deadline = performance.now() + options.readyTimeoutMs
      while (performance.now() < deadline && !stopPolling.aborted) {
        const remaining = Math.ceil(deadline - performance.now())
        const status = await probeStatus(options.readyUrl, AbortSignal.any([stopPolling, AbortSignal.timeout(Math.max(1, Math.min(remaining, 1_000)))]))
        await checkRunning()
        if (status !== undefined && status < 500 && performance.now() < deadline) {
          state.state = "ready"
          return
        }
        await delay(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - performance.now())), undefined, { signal: stopPolling }).catch(() => undefined)
      }
      await checkRunning()
      throw await failure("serve-ready-timeout", `App server did not become ready at ${options.readyUrl} within ${options.readyTimeoutMs} ms.`)
    }

    let stopping: Promise<void> | undefined
    const stop = () => stopping ??= (async () => {
      // The leader may already have exited while descendants still hold the group.
      if (child.pid && signalGroup(child.pid, "SIGTERM")) {
        const deadline = performance.now() + GRACE_MS
        while (signalGroup(child.pid, 0)) {
          const remaining = deadline - performance.now()
          if (remaining <= 0) {
            signalGroup(child.pid, "SIGKILL")
            break
          }
          await delay(Math.min(remaining, POLL_INTERVAL_MS))
        }
      }
      await exited
    })()

    return { snapshot: () => ({ ...state }), waitUntilReady, checkRunning, exited, stop }
  } finally {
    await log.close()
  }
}

function probeStatus(url: string, signal: AbortSignal): Promise<number | undefined> {
  // Use a direct connection: no environment proxy, redirects, or response body.
  const get = new URL(url).protocol === "https:" ? httpsGet : httpGet
  return new Promise((resolveStatus) => {
    const request = get(url, { signal, agent: false }, (response) => {
      resolveStatus(response.statusCode)
      response.destroy()
    })
    request.once("error", () => resolveStatus(undefined))
  })
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

async function logTail(path: string): Promise<string> {
  const file = await open(path, "r")
  try {
    const { size } = await file.stat()
    const buffer = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length)
    return buffer.toString("utf8", 0, bytesRead)
  } finally {
    await file.close()
  }
}
