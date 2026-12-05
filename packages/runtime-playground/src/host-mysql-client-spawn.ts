/**
 * Host spawn boundary for runtimes backed by an external MySQL service.
 *
 * PHP runs inside php-wasm, so exec(), shell_exec(), popen() and proc_open()
 * only reach the host through the spawn handler installed on each PHP
 * instance. By default Playground installs its sandboxed handler, which only
 * emulates a few in-sandbox commands (php, ls, pwd, ...). Runtimes whose
 * WordPress database is an external MySQL service (`database_type=mysql`)
 * additionally get the host MySQL client binaries, pinned to that service.
 * Every other host command is refused with a clear error.
 *
 * This module is the single owner of that allowlist. It is loaded inside the
 * Playground CLI worker threads (see patches/@wp-playground+cli+3.1.46.patch),
 * so it may only import Node built-ins.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import { accessSync, constants as fsConstants } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { constants as osConstants, tmpdir } from "node:os"
import { delimiter, join, posix } from "node:path"

export const HOST_SPAWN_POLICY_SCHEMA = "wp-codebox/host-spawn-policy/v1"

/** The only host binaries a database_type=mysql run may start. */
export const HOST_MYSQL_CLIENT_COMMANDS = ["mysql", "mysqldump", "mariadb", "mariadb-dump"] as const
export type HostMysqlClientCommand = (typeof HOST_MYSQL_CLIENT_COMMANDS)[number]

// MariaDB ships both names; hosts may only provide one of them.
const HOST_MYSQL_CLIENT_ALIASES: Record<HostMysqlClientCommand, HostMysqlClientCommand> = {
  mysql: "mariadb",
  mariadb: "mysql",
  mysqldump: "mariadb-dump",
  "mariadb-dump": "mysqldump",
}

// Commands php-wasm's sandboxed spawn handler emulates inside the VFS. They
// never reach the host and stay available (PHPUnit process isolation needs php).
const SANDBOX_EMULATED_COMMANDS = new Set(["php", "ls", "pwd", "tput", "less"])

export interface HostMysqlClientConnection {
  host: string
  port?: string
  user: string
  password: string
}

export interface HostSpawnPolicy {
  schema: typeof HOST_SPAWN_POLICY_SCHEMA
  /** URL of this module; the Playground CLI worker imports it to build the handler. */
  module: string
  mysqlClient: HostMysqlClientConnection
}

/**
 * Returns the host spawn policy for a runtime, or undefined when the runtime
 * keeps Playground's default sandboxed spawn behavior. Only runtimes whose
 * database is an external MySQL service with a DB_HOST binding qualify; these
 * are exactly the runtimes where wordpress.phpunit resolves database_type=mysql.
 */
export function hostMysqlClientSpawnPolicy(databaseSetup: string | undefined, env: Record<string, string> | undefined): HostSpawnPolicy | undefined {
  if (databaseSetup !== "external") return undefined
  const rawHost = env?.DB_HOST?.trim()
  if (!rawHost) return undefined
  let host = rawHost
  let port = env?.DB_PORT?.trim() || undefined
  const hostWithPort = /^([^:]+):(\d+)$/.exec(rawHost)
  if (hostWithPort) {
    host = hostWithPort[1]
    port ??= hostWithPort[2]
  }
  return {
    schema: HOST_SPAWN_POLICY_SCHEMA,
    module: import.meta.url,
    mysqlClient: {
      host,
      ...(port ? { port } : {}),
      user: env?.DB_USER || "root",
      password: env?.DB_PASSWORD ?? "",
    },
  }
}

export class UnsupportedShellSyntaxError extends Error {
  constructor(detail: string) {
    super(`unsupported shell syntax: ${detail}`)
    this.name = "UnsupportedShellSyntaxError"
  }
}

export interface ShellRedirect {
  fd: number
  op: "<" | ">" | ">>" | ">&"
  target: string
}

export interface ParsedShellCommand {
  argv: string[]
  redirects: ShellRedirect[]
}

/**
 * Parses the small shell subset PHP code uses to drive CLI clients: words with
 * single/double quotes and backslash escapes, plus `<`, `>`, `>>` and `n>&m`
 * redirections. Pipes, command lists, background jobs, subshells, heredocs and
 * expansions are rejected rather than guessed at.
 */
export function parseShellCommand(command: string): ParsedShellCommand {
  const argv: string[] = []
  const redirects: ShellRedirect[] = []
  let pending: Omit<ShellRedirect, "target"> | undefined
  let index = 0
  const length = command.length
  const isSpace = (character: string) => character === " " || character === "\t" || character === "\n" || character === "\r"
  const unsupported = (character: string) => {
    const names: Record<string, string> = { "|": "pipes", ";": "command lists", "&": "background jobs and && lists", "(": "subshells", ")": "subshells", "`": "command substitution", "$": "variable or command expansion" }
    return new UnsupportedShellSyntaxError(`${names[character] ?? character} ('${character}')`)
  }

  while (index < length) {
    const character = command[index]!
    if (isSpace(character)) {
      index += 1
      continue
    }
    if ("|;&()`".includes(character)) throw unsupported(character)
    const redirect = /^(\d*)(>>|>&|<|>)/.exec(command.slice(index))
    if (redirect) {
      if (pending) throw new UnsupportedShellSyntaxError("redirection without a target")
      const op = redirect[2] as ShellRedirect["op"]
      const next = command[index + redirect[0].length]
      if (op === "<" && (next === "<" || next === ">")) throw new UnsupportedShellSyntaxError("heredocs and read-write redirection")
      pending = { fd: redirect[1] ? Number(redirect[1]) : op === "<" ? 0 : 1, op }
      index += redirect[0].length
      continue
    }

    let word = ""
    while (index < length) {
      const current = command[index]!
      if (isSpace(current) || "|;&<>()".includes(current)) break
      if (current === "`" || current === "$") throw unsupported(current)
      if (current === "'") {
        const end = command.indexOf("'", index + 1)
        if (end === -1) throw new UnsupportedShellSyntaxError("unterminated single quote")
        word += command.slice(index + 1, end)
        index = end + 1
        continue
      }
      if (current === "\"") {
        index += 1
        while (index < length && command[index] !== "\"") {
          const inner = command[index]!
          if (inner === "\\" && index + 1 < length && "\"\\$`\n".includes(command[index + 1]!)) {
            if (command[index + 1] !== "\n") word += command[index + 1]
            index += 2
            continue
          }
          if (inner === "$" || inner === "`") throw unsupported(inner)
          word += inner
          index += 1
        }
        if (index >= length) throw new UnsupportedShellSyntaxError("unterminated double quote")
        index += 1
        continue
      }
      if (current === "\\") {
        if (index + 1 < length && command[index + 1] !== "\n") word += command[index + 1]
        index += 2
        continue
      }
      word += current
      index += 1
    }

    if (pending) {
      redirects.push({ ...pending, target: word })
      pending = undefined
    } else {
      argv.push(word)
    }
  }
  if (pending) throw new UnsupportedShellSyntaxError("redirection without a target")
  return { argv, redirects }
}

export type SpawnRequestPlan =
  | { kind: "sandbox" }
  | { kind: "mysql-client"; client: HostMysqlClientCommand; args: string[]; redirects: ShellRedirect[] }
  | { kind: "refuse"; message: string; redirects: ShellRedirect[] }

function commandBasename(command: string | undefined): string {
  return (command ?? "").split("/").pop() ?? ""
}

function isHostMysqlClient(name: string): name is HostMysqlClientCommand {
  return (HOST_MYSQL_CLIENT_COMMANDS as readonly string[]).includes(name)
}

function isSandboxEmulated(argv: string[]): boolean {
  const command = argv[0] ?? ""
  return SANDBOX_EMULATED_COMMANDS.has(commandBasename(command))
    || command.endsWith(".php")
    || command.endsWith(".phar")
    || (command === "/usr/bin/env" && argv[1] === "stty")
}

function refusal(name: string, redirects: ShellRedirect[] = []): SpawnRequestPlan {
  return {
    kind: "refuse",
    message: `wp-codebox: refused to spawn "${name}": database_type=mysql runs may only start the host MySQL clients (${HOST_MYSQL_CLIENT_COMMANDS.join(", ")}); other host commands are not available to sandboxed PHP.\n`,
    redirects,
  }
}

/**
 * Decides how a spawn request from PHP is served: by php-wasm's sandboxed
 * handler, by a host MySQL client, or refused.
 */
export function classifySpawnRequest(command: string | string[], args: string[] = []): SpawnRequestPlan {
  let parsed: ParsedShellCommand
  try {
    if (Array.isArray(command)) {
      parsed = { argv: [...command], redirects: [] }
    } else if (args.length > 0) {
      parsed = { argv: [command, ...args], redirects: [] }
    } else {
      parsed = parseShellCommand(command)
    }
    if ((parsed.argv[0] === "/bin/sh" || parsed.argv[0] === "sh") && parsed.argv[1] === "-c" && typeof parsed.argv[2] === "string") {
      parsed = parseShellCommand(parsed.argv[2])
    }
  } catch (error) {
    if (!(error instanceof UnsupportedShellSyntaxError)) throw error
    const raw = Array.isArray(command) ? command.join(" ") : [command, ...args].join(" ")
    const first = (raw.trim().replace(/^(?:\/bin\/)?sh\s+-c\s+["']?/, "").replace(/^exec\s+/, "").split(/\s+/)[0] ?? "").replace(/["']/g, "")
    const name = commandBasename(first)
    if (isHostMysqlClient(name)) {
      return { kind: "refuse", message: `wp-codebox: refused to spawn "${name}": ${error.message}. The host MySQL client boundary supports one command with quoted arguments and <, >, >>, 2>&1 redirections.\n`, redirects: [] }
    }
    if (isSandboxEmulated([first])) return { kind: "sandbox" }
    return refusal(name || raw.trim())
  }

  const argv = parsed.argv[0] === "exec" ? parsed.argv.slice(1) : parsed.argv
  const name = commandBasename(argv[0])
  if (isHostMysqlClient(name)) return { kind: "mysql-client", client: name, args: argv.slice(1), redirects: parsed.redirects }
  if (isSandboxEmulated(argv)) return { kind: "sandbox" }
  return refusal(name || "(empty command)", parsed.redirects)
}

// Connection options a caller may pass are dropped: the run's own endpoint
// and credentials come from the private option file (exact names only).
const CONNECTION_OPTIONS_WITH_VALUE = new Set(["host", "port", "user", "socket", "protocol"])
const CONNECTION_FLAGS = new Set(["password", "skip-password"])

/**
 * Options a sandboxed caller may pass, per client. Everything else is refused:
 * MySQL clients accept any unambiguous option prefix, so only an exact-name
 * allowlist keeps options that run host commands, read or write host files,
 * or load host libraries (system, source, tee, pager, result-file, tab,
 * log-error, plugin-dir, defaults-file, local-infile, ...) out of reach.
 */
interface ClientOptionPolicy {
  long: ReadonlySet<string>
  longWithValue: ReadonlySet<string>
  short: ReadonlySet<string>
  shortWithValue: ReadonlySet<string>
}

const MYSQL_OPTIONS: ClientOptionPolicy = {
  long: new Set(["batch", "silent", "skip-column-names", "column-names", "raw", "force", "verbose", "table", "vertical", "quick", "show-warnings", "comments", "skip-comments", "binary-mode", "unbuffered"]),
  longWithValue: new Set(["execute", "database", "default-character-set", "max-allowed-packet", "connect-timeout"]),
  short: new Set(["B", "s", "N", "r", "f", "v", "t", "E", "q", "n"]),
  shortWithValue: new Set(["e", "D"]),
}

const MYSQLDUMP_OPTIONS: ClientOptionPolicy = {
  long: new Set(["single-transaction", "no-data", "no-create-info", "no-create-db", "add-drop-table", "skip-add-drop-table", "add-drop-database", "compact", "complete-insert", "extended-insert", "skip-extended-insert", "comments", "skip-comments", "lock-tables", "skip-lock-tables", "add-locks", "skip-add-locks", "disable-keys", "skip-disable-keys", "quick", "skip-quick", "opt", "skip-opt", "routines", "triggers", "skip-triggers", "events", "databases", "tables", "hex-blob", "insert-ignore", "replace", "no-tablespaces", "create-options", "order-by-primary", "skip-dump-date", "tz-utc", "skip-tz-utc"]),
  longWithValue: new Set(["where", "default-character-set", "max-allowed-packet", "ignore-table"]),
  short: new Set(["d", "t", "n", "B", "q", "c", "e", "K", "R", "E", "x"]),
  shortWithValue: new Set(["w"]),
}

/** Options always passed to the interactive clients, after the option file. */
const MYSQL_FORCED_OPTIONS = ["--sandbox", "--local-infile=0"]

export class RefusedMysqlClientOptionError extends Error {
  constructor(option: string) {
    super(`option ${option} is not available through the host MySQL client boundary`)
    this.name = "RefusedMysqlClientOptionError"
  }
}

/**
 * The argv passed to a host MySQL client after its private option file:
 * forced safety options, then the caller's arguments with connection options
 * dropped. Throws RefusedMysqlClientOptionError for any option outside the
 * client's allowlist. `-p`/`--password` never consume the next argument,
 * matching the MySQL client's own parsing.
 */
export function mysqlClientArgs(client: HostMysqlClientCommand, args: readonly string[]): string[] {
  const dump = client === "mysqldump" || client === "mariadb-dump"
  const policy = dump ? MYSQLDUMP_OPTIONS : MYSQL_OPTIONS
  const kept: string[] = dump ? [] : [...MYSQL_FORCED_OPTIONS]
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === "--") {
      kept.push(...args.slice(index))
      break
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=")
      const name = (equals === -1 ? arg.slice(2) : arg.slice(2, equals)).replaceAll("_", "-")
      if (CONNECTION_OPTIONS_WITH_VALUE.has(name)) {
        if (equals === -1) index += 1
        continue
      }
      if (CONNECTION_FLAGS.has(name)) continue
      if (policy.long.has(name) && equals === -1) {
        kept.push(arg)
        continue
      }
      if (policy.longWithValue.has(name)) {
        if (equals !== -1) {
          kept.push(arg)
        } else {
          if (index + 1 >= args.length) throw new RefusedMysqlClientOptionError(`--${name} without a value`)
          kept.push(arg, args[index + 1]!)
          index += 1
        }
        continue
      }
      throw new RefusedMysqlClientOptionError(`--${name}`)
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const letter = arg[1]!
      if ("hPuS".includes(letter)) {
        if (arg.length === 2) index += 1
        continue
      }
      if (letter === "p") continue
      if (policy.shortWithValue.has(letter)) {
        if (arg.length > 2) {
          kept.push(arg)
        } else {
          if (index + 1 >= args.length) throw new RefusedMysqlClientOptionError(`-${letter} without a value`)
          kept.push(arg, args[index + 1]!)
          index += 1
        }
        continue
      }
      for (const flag of arg.slice(1)) {
        if (!policy.short.has(flag)) throw new RefusedMysqlClientOptionError(`-${flag}`)
      }
      kept.push(arg)
      continue
    }
    kept.push(arg)
  }
  return kept
}

function optionFileValue(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("\n", "\\n")}"`
}

export function mysqlClientOptionFile(connection: HostMysqlClientConnection): string {
  return [
    "[client]",
    `host=${optionFileValue(connection.host)}`,
    ...(connection.port ? [`port=${Number.parseInt(connection.port, 10)}`] : []),
    `user=${optionFileValue(connection.user)}`,
    `password=${optionFileValue(connection.password)}`,
    "protocol=TCP",
    "",
  ].join("\n")
}

export function resolveHostMysqlClientBinary(client: HostMysqlClientCommand, pathValue = process.env.PATH ?? ""): string | undefined {
  for (const name of [client, HOST_MYSQL_CLIENT_ALIASES[client]]) {
    for (const directory of pathValue.split(delimiter)) {
      if (!directory) continue
      const candidate = join(directory, name)
      try {
        accessSync(candidate, fsConstants.X_OK)
        return candidate
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  return undefined
}

/** The subset of the php-wasm PHP API the handler uses for VFS redirections. */
interface SpawningPhp {
  cwd(): string
  fileExists(path: string): boolean
  readFileAsBuffer(path: string): Uint8Array
  writeFile(path: string, data: Uint8Array): void
}

interface SpawnOptions {
  cwd?: string
  env?: Record<string, string>
}

type SpawnHandler = (this: unknown, command: string | string[], args?: string[], options?: SpawnOptions) => unknown

let nextPid = 700_000

/** Child process shape php-wasm's proc_open()/popen() bridge consumes. */
class HostSpawnedProcess extends EventEmitter {
  readonly pid = nextPid++
  readonly stdout = new EventEmitter()
  readonly stderr = new EventEmitter()
  readonly stdin: EventEmitter & { closed: boolean; write(chunk: Uint8Array): boolean; end(): void }
  private exited = false
  private forward?: (chunk: Uint8Array | undefined) => void
  private buffered: Array<Uint8Array | undefined> = []

  constructor() {
    super()
    const stdin = new EventEmitter() as HostSpawnedProcess["stdin"]
    stdin.closed = false
    stdin.write = (chunk) => {
      if (stdin.closed) return false
      const copy = Uint8Array.from(chunk)
      if (this.forward) this.forward(copy)
      else this.buffered.push(copy)
      return true
    }
    stdin.end = () => {
      if (stdin.closed) return
      stdin.closed = true
      if (this.forward) this.forward(undefined)
      else this.buffered.push(undefined)
      stdin.emit("finish")
    }
    this.stdin = stdin
  }

  forwardStdin(target: (chunk: Uint8Array | undefined) => void): void {
    this.forward = target
    for (const chunk of this.buffered) target(chunk)
    this.buffered = []
  }

  write(fd: 1 | 2, data: Uint8Array | string): void {
    if (this.exited) return
    const chunk = typeof data === "string" ? Buffer.from(data) : data
    if (chunk.length > 0) (fd === 1 ? this.stdout : this.stderr).emit("data", chunk)
  }

  exit(code: number): void {
    if (this.exited) return
    this.exited = true
    this.stdin.closed = true
    this.emit("exit", code)
  }
}

type OutputSink = { kind: "pipe"; fd: 1 | 2 } | { kind: "null" } | { kind: "file"; path: string; append: boolean; chunks: Uint8Array[] }

interface RedirectPlan {
  stdinPath?: string
  stdout: OutputSink
  stderr: OutputSink
}

function planRedirects(redirects: ShellRedirect[], cwd: string): RedirectPlan {
  const plan: RedirectPlan = { stdout: { kind: "pipe", fd: 1 }, stderr: { kind: "pipe", fd: 2 } }
  for (const redirect of redirects) {
    const target = redirect.target === "/dev/null" ? redirect.target : posix.resolve(cwd, redirect.target)
    if (redirect.op === "<") {
      if (redirect.fd !== 0) throw new UnsupportedShellSyntaxError(`input redirection of fd ${redirect.fd}`)
      plan.stdinPath = target
      continue
    }
    if (redirect.fd !== 1 && redirect.fd !== 2) throw new UnsupportedShellSyntaxError(`output redirection of fd ${redirect.fd}`)
    let sink: OutputSink
    if (redirect.op === ">&") {
      if (redirect.target !== "1" && redirect.target !== "2") throw new UnsupportedShellSyntaxError(`duplication of fd ${redirect.target}`)
      sink = redirect.target === "1" ? plan.stdout : plan.stderr
    } else {
      sink = target === "/dev/null" ? { kind: "null" } : { kind: "file", path: target, append: redirect.op === ">>", chunks: [] }
    }
    if (redirect.fd === 1) plan.stdout = sink
    else plan.stderr = sink
  }
  return plan
}

function route(proc: HostSpawnedProcess, sink: OutputSink, data: Uint8Array | string): void {
  if (sink.kind === "pipe") proc.write(sink.fd, data)
  else if (sink.kind === "file") sink.chunks.push(typeof data === "string" ? Buffer.from(data) : Uint8Array.from(data))
}

function flushFileSinks(php: SpawningPhp, plan: RedirectPlan): void {
  const sinks = new Set([plan.stdout, plan.stderr])
  for (const sink of sinks) {
    if (sink.kind !== "file") continue
    const previous = sink.append && php.fileExists(sink.path) ? [php.readFileAsBuffer(sink.path)] : []
    php.writeFile(sink.path, Buffer.concat([...previous, ...sink.chunks]))
  }
}

function refusedProcess(message: string, redirects: ShellRedirect[]): HostSpawnedProcess {
  const proc = new HostSpawnedProcess()
  let stderrFd: 1 | 2 = 2
  try {
    const sink = planRedirects(redirects, "/").stderr
    if (sink.kind === "pipe") stderrFd = sink.fd
  } catch {
    // Report on stderr when the redirections themselves are unsupported.
  }
  setTimeout(() => {
    proc.emit("spawn", true)
    proc.write(stderrFd, message)
    setTimeout(() => proc.exit(127), 1)
  }, 0)
  return proc
}

function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  const signalNumber = signal ? osConstants.signals[signal] : undefined
  return signalNumber ? 128 + signalNumber : 1
}

function spawnHostMysqlClient(php: SpawningPhp, plan: Extract<SpawnRequestPlan, { kind: "mysql-client" }>, connection: HostMysqlClientConnection, options: SpawnOptions): HostSpawnedProcess {
  const proc = new HostSpawnedProcess()
  // popen() (exec, shell_exec, system) passes no options and gives the command
  // no stdin; proc_open() always passes a cwd and may pipe stdin.
  const forwardsStdin = options.cwd !== undefined
  let spawned = false
  const announce = () => {
    if (!spawned) {
      spawned = true
      proc.emit("spawn", true)
    }
  }
  const fail = (message: string, code: number) => {
    announce()
    proc.write(2, `wp-codebox: ${plan.client}: ${message}\n`)
    setTimeout(() => proc.exit(code), 1)
  }

  setTimeout(async () => {
    let redirects: RedirectPlan
    try {
      redirects = planRedirects(plan.redirects, options.cwd ?? php.cwd())
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), 2)
      return
    }
    const binary = resolveHostMysqlClientBinary(plan.client)
    if (!binary) {
      fail(`not found on the host PATH (looked for ${plan.client} and ${HOST_MYSQL_CLIENT_ALIASES[plan.client]})`, 127)
      return
    }
    // A client without --sandbox (MySQL, MariaDB before 10.5.25) rejects the
    // forced option and exits before connecting, so the boundary fails closed.
    let clientArgs: string[]
    try {
      clientArgs = mysqlClientArgs(plan.client, plan.args)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), 2)
      return
    }
    let input: Uint8Array | undefined
    if (redirects.stdinPath === "/dev/null") {
      input = new Uint8Array()
    } else if (redirects.stdinPath !== undefined) {
      if (!php.fileExists(redirects.stdinPath)) {
        fail(`${redirects.stdinPath}: No such file or directory`, 1)
        return
      }
      input = php.readFileAsBuffer(redirects.stdinPath)
    }

    let optionDirectory: string | undefined
    let child: ChildProcessWithoutNullStreams
    try {
      optionDirectory = await mkdtemp(join(tmpdir(), "wp-codebox-mysql-client-"))
      const optionFile = join(optionDirectory, "client.cnf")
      await writeFile(optionFile, mysqlClientOptionFile(connection), { mode: 0o600 })
      child = spawn(binary, [`--defaults-file=${optionFile}`, ...clientArgs], {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? "", ...(process.env.LANG ? { LANG: process.env.LANG } : {}) },
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (error) {
      if (optionDirectory) await rm(optionDirectory, { recursive: true, force: true }).catch(() => undefined)
      fail(error instanceof Error ? error.message : String(error), 126)
      return
    }

    let finished = false
    const finish = async (code: number) => {
      if (finished) return
      finished = true
      await rm(optionDirectory!, { recursive: true, force: true }).catch(() => undefined)
      announce()
      try {
        flushFileSinks(php, redirects)
      } catch (error) {
        proc.write(2, `wp-codebox: ${plan.client}: could not write redirected output: ${error instanceof Error ? error.message : String(error)}\n`)
        if (code === 0) code = 1
      }
      setTimeout(() => proc.exit(code), 1)
    }
    child.on("spawn", announce)
    child.stdout.on("data", (data: Buffer) => route(proc, redirects.stdout, data))
    child.stderr.on("data", (data: Buffer) => route(proc, redirects.stderr, data))
    child.stdin.on("error", () => undefined)
    child.on("error", (error) => {
      route(proc, redirects.stderr, `wp-codebox: ${plan.client}: ${error.message}\n`)
      if (!spawned) void finish(126)
    })
    child.on("close", (code, signal) => void finish(exitCodeFor(code, signal)))

    if (input !== undefined) {
      child.stdin.end(input)
    } else if (forwardsStdin) {
      proc.forwardStdin((chunk) => chunk === undefined ? child.stdin.end() : child.stdin.write(chunk))
    } else {
      child.stdin.end()
    }
  }, 0)
  return proc
}

/**
 * Wraps php-wasm's sandboxed spawn handler. The Playground CLI worker calls
 * this with the policy produced by hostMysqlClientSpawnPolicy().
 */
export function createHostSpawnHandler(sandboxed: SpawnHandler, policy: HostSpawnPolicy): SpawnHandler {
  if (policy?.schema !== HOST_SPAWN_POLICY_SCHEMA || !policy.mysqlClient?.host) {
    throw new Error(`wp-codebox host spawn policy must use ${HOST_SPAWN_POLICY_SCHEMA} with a MySQL client endpoint`)
  }
  return function hostSpawnHandler(this: unknown, command: string | string[], args: string[] = [], options: SpawnOptions = {}) {
    const plan = classifySpawnRequest(command, args)
    if (plan.kind === "sandbox") return sandboxed.call(this, command, args, options)
    if (plan.kind === "refuse") return refusedProcess(plan.message, plan.redirects)
    return spawnHostMysqlClient(this as SpawningPhp, plan, policy.mysqlClient, options)
  }
}
