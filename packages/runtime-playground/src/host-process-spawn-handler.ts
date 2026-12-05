import { spawn, type ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync } from "node:fs"
import { constants as osConstants } from "node:os"
import { posix } from "node:path"

/**
 * Host process execution for PHP `exec()`, `proc_open()` and friends.
 *
 * This module is loaded inside Playground worker threads (by module URL), so it
 * must only depend on Node built-ins and receive structured-cloneable options.
 */

/** Codebox-internal sandbox PHP binary used by the PHPUnit process-isolation adapter. */
export const SANDBOXED_PHP_BINARY = "/internal/shared/bin/php"

export interface HostProcessPathMapping {
  /** Absolute path inside the PHP virtual filesystem. */
  vfsPath: string
  /** Host directory backing that VFS path. */
  hostPath: string
}

/** Structured-cloneable options passed from the runtime to Playground workers. */
export interface HostProcessWorkerOptions {
  mode: "shell"
  /** File URL of this module, imported by Playground worker threads. */
  module: string
  /** Environment for host commands: run env, PATH and TMPDIR. */
  env: Record<string, string>
  /** Per-run host temp directory, identity-mounted inside PHP and used as sys_temp_dir. */
  tempDirectory: string
  /** VFS-to-host mappings used to resolve the PHP working directory on the host. */
  pathMappings: HostProcessPathMapping[]
}

type SpawnHandler = (command: string | string[], args?: string[], options?: { cwd?: string; env?: Record<string, string> }) => unknown

export interface HostShellSpawnHandlerOptions extends Omit<HostProcessWorkerOptions, "module" | "mode"> {
  /** Sandboxed handler that keeps running Codebox's own sandbox PHP binary inside php-wasm. */
  sandboxed?: SpawnHandler
}

/**
 * Creates a php-wasm spawn handler that runs commands through the host shell.
 *
 * String commands run as `/bin/sh -c <command>`, argv commands run directly,
 * matching native PHP. The handler never parses or filters commands; the only
 * routing rule keeps Codebox's internal sandbox PHP binary (a VFS-only path)
 * on the sandboxed handler so PHPUnit process isolation keeps working.
 */
export function createHostShellSpawnHandler(options: HostShellSpawnHandlerOptions): SpawnHandler {
  return (command, args = [], spawnOptions = {}) => {
    const argv = Array.isArray(command) ? command : args.length > 0 ? [command, ...args] : undefined
    const commandLine = Array.isArray(command) ? command.join(" ") : command
    if (options.sandboxed && runsSandboxedPhpBinary(argv, commandLine)) {
      return options.sandboxed(command, args, spawnOptions)
    }

    const file = argv ? argv[0]! : "/bin/sh"
    const fileArgs = argv ? argv.slice(1) : ["-c", commandLine]
    return new HostShellProcess(file, fileArgs, {
      cwd: resolveHostWorkingDirectory(spawnOptions.cwd, options),
      env: hostProcessEnvironment(options.env, spawnOptions.env, options.tempDirectory),
    })
  }
}

export function resolveHostWorkingDirectory(vfsCwd: string | undefined, options: Pick<HostProcessWorkerOptions, "tempDirectory" | "pathMappings">): string {
  if (!vfsCwd || !vfsCwd.startsWith("/")) return options.tempDirectory
  const cwd = posix.normalize(vfsCwd)
  let best: HostProcessPathMapping | undefined
  for (const mapping of options.pathMappings) {
    const vfsPath = posix.normalize(mapping.vfsPath).replace(/\/+$/, "") || "/"
    if (cwd !== vfsPath && !cwd.startsWith(vfsPath === "/" ? "/" : `${vfsPath}/`)) continue
    if (!best || vfsPath.length > posix.normalize(best.vfsPath).replace(/\/+$/, "").length) best = { vfsPath, hostPath: mapping.hostPath }
  }
  if (!best) return options.tempDirectory
  const hostPath = posix.join(best.hostPath, posix.relative(best.vfsPath, cwd))
  return existsSync(hostPath) ? hostPath : options.tempDirectory
}

function hostProcessEnvironment(base: Record<string, string>, fromPhp: Record<string, string> | undefined, tempDirectory: string): Record<string, string> {
  const environment: Record<string, string> = { ...base }
  for (const [name, value] of Object.entries(fromPhp ?? {})) {
    // PHP often forwards getenv(); Emscripten's synthetic defaults are not host values.
    if (EMSCRIPTEN_DEFAULT_ENV[name] === value || (name === "PATH" && value === "/")) continue
    environment[name] = value
  }
  if (!environment.PATH) environment.PATH = "/usr/local/bin:/usr/bin:/bin"
  environment.TMPDIR = tempDirectory
  return environment
}

const EMSCRIPTEN_DEFAULT_ENV: Record<string, string> = {
  USER: "web_user",
  LOGNAME: "web_user",
  HOME: "/home/web_user",
  PWD: "/",
  _: "./this.program",
}

function runsSandboxedPhpBinary(argv: string[] | undefined, commandLine: string): boolean {
  if (argv) {
    if (argv[0] === SANDBOXED_PHP_BINARY) return true
    if (argv[0] !== "/bin/sh" || argv[1] !== "-c") return false
    commandLine = argv[2] ?? ""
  }
  return /^\s*(?:exec\s+)?(['"]?)\/internal\/shared\/bin\/php\1(?:\s|$)/.test(commandLine)
}

/**
 * Adapts a Node child process to the php-wasm spawn contract: `spawn` is
 * emitted before `exit`, and `exit` waits until stdout and stderr have been
 * fully delivered so PHP never loses trailing output.
 */
class HostShellProcess extends EventEmitter {
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly stdin: NonNullable<ChildProcess["stdin"]> | ClosedStdin
  readonly pid: number
  private readonly child: ChildProcess

  constructor(file: string, args: string[], options: { cwd: string; env: Record<string, string> }) {
    super()
    this.child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] })
    this.pid = this.child.pid ?? nextSyntheticPid++
    this.stdin = this.child.stdin ?? new ClosedStdin()
    // A command may exit without reading stdin; PHP's late writes must not crash the worker.
    this.child.stdin?.on("error", () => undefined)
    this.child.stdout?.on("data", (chunk: Buffer) => this.stdout.emit("data", new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)))
    this.child.stderr?.on("data", (chunk: Buffer) => this.stderr.emit("data", new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)))

    let spawned = false
    let exited = false
    this.child.once("spawn", () => {
      spawned = true
      this.emit("spawn", true)
    })
    this.child.once("error", (error: NodeJS.ErrnoException) => {
      if (spawned || exited) return
      // Native PHP forks first and the child exits 127 when exec fails.
      exited = true
      setTimeout(() => {
        this.emit("spawn", true)
        this.stderr.emit("data", new TextEncoder().encode(`${file}: ${error.message}\n`))
        this.emit("exit", 127)
      })
    })
    this.child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return
      exited = true
      this.emit("exit", code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1))
    })
  }

  get killed(): boolean {
    return this.child.killed
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    return this.child.kill(signal)
  }
}

class ClosedStdin extends EventEmitter {
  closed = true
  write(): boolean {
    return false
  }
  end(): void {}
}

let nextSyntheticPid = 900_000
