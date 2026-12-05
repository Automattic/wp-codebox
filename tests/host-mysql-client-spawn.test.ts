import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventEmitter } from "node:events"

import {
  HOST_MYSQL_CLIENT_COMMANDS,
  classifySpawnRequest,
  createHostSpawnHandler,
  hostMysqlClientSpawnPolicy,
  mysqlClientOptionFile,
  parseShellCommand,
  mysqlClientArgs,
} from "../packages/runtime-playground/src/host-mysql-client-spawn.js"
import { playgroundHostSpawnOptions } from "../packages/runtime-playground/src/playground-cli-runner.js"
import type { RuntimeCreateSpec } from "../packages/runtime-core/src/index.js"

// Policy: only external MySQL runtimes with a DB_HOST binding get host clients.
assert.equal(hostMysqlClientSpawnPolicy(undefined, { DB_HOST: "127.0.0.1" }), undefined)
assert.equal(hostMysqlClientSpawnPolicy("custom-drop-in", { DB_HOST: "127.0.0.1" }), undefined)
assert.equal(hostMysqlClientSpawnPolicy("external", {}), undefined)
const policy = hostMysqlClientSpawnPolicy("external", { DB_HOST: "127.0.0.1", DB_PORT: "33060", DB_USER: "runtime", DB_PASSWORD: "s3cr\"et" })
assert.deepEqual(policy?.mysqlClient, { host: "127.0.0.1", port: "33060", user: "runtime", password: "s3cr\"et" })
assert.match(policy?.module ?? "", /host-mysql-client-spawn\.(ts|js)$/)
assert.deepEqual(hostMysqlClientSpawnPolicy("external", { DB_HOST: "db.internal:3307" })?.mysqlClient, { host: "db.internal", port: "3307", user: "root", password: "" })

const runtimeSpec = (databaseSetup: RuntimeCreateSpec["environment"]["databaseSetup"], runtimeEnv: Record<string, string>): RuntimeCreateSpec => ({
  backend: "wordpress",
  environment: { kind: "wordpress", databaseSetup },
  policy: { network: "deny", commands: [] },
  runtimeEnv,
} as unknown as RuntimeCreateSpec)
assert.deepEqual(playgroundHostSpawnOptions(runtimeSpec(undefined, {})), {}, "SQLite/default runtimes keep the sandboxed spawn handler")
assert.equal(playgroundHostSpawnOptions(runtimeSpec("external", { DB_HOST: "127.0.0.1", DB_PORT: "3306" })).wpCodeboxHostSpawnPolicy?.mysqlClient.port, "3306")

// Shell subset.
assert.deepEqual(parseShellCommand(`mysql -u 'root' -p'p w' -h "127.0.0.1:3306" -e "SELECT \\"x\\"" runtime < '/tmp/a b.sql' 2>&1`), {
  argv: ["mysql", "-u", "root", "-pp w", "-h", "127.0.0.1:3306", "-e", "SELECT \"x\"", "runtime"],
  redirects: [{ fd: 0, op: "<", target: "/tmp/a b.sql" }, { fd: 2, op: ">&", target: "1" }],
})
assert.deepEqual(parseShellCommand("mysqldump runtime >>/tmp/out.sql 2>/dev/null").redirects, [
  { fd: 1, op: ">>", target: "/tmp/out.sql" },
  { fd: 2, op: ">", target: "/dev/null" },
])
for (const unsupported of ["mysql runtime | tee x", "mysql runtime; rm -rf /", "mysql runtime && ls", "mysql -e \"$(id)\"", "mysql -e `id`", "mysql <<EOF", "mysql -e 'unterminated"]) {
  assert.throws(() => parseShellCommand(unsupported), /unsupported shell syntax/, unsupported)
}

// Classification: one allowlist, everything else refused or left to the sandbox.
for (const client of HOST_MYSQL_CLIENT_COMMANDS) {
  assert.equal(classifySpawnRequest(`/usr/bin/${client} --version`).kind, "mysql-client")
}
assert.equal(classifySpawnRequest(["/bin/sh", "-c", "exec mysql -e 'SELECT 1'"]).kind, "mysql-client")
assert.equal(classifySpawnRequest("mysql", ["-e", "SELECT 1"]).kind, "mysql-client")
assert.equal(classifySpawnRequest("'/internal/shared/bin/php' -d x=1 -f /tmp/job.php 2>&1").kind, "sandbox")
assert.equal(classifySpawnRequest(["/internal/shared/bin/php", "-v"]).kind, "sandbox")
assert.equal(classifySpawnRequest("ls | grep x").kind, "sandbox")
const refusedCurl = classifySpawnRequest("curl https://example.com 2>&1")
assert.equal(refusedCurl.kind, "refuse")
assert.match(refusedCurl.kind === "refuse" ? refusedCurl.message : "", /refused to spawn "curl".*mysql, mysqldump, mariadb, mariadb-dump/)
const refusedPipe = classifySpawnRequest("mysql runtime | sh")
assert.equal(refusedPipe.kind, "refuse")
assert.match(refusedPipe.kind === "refuse" ? refusedPipe.message : "", /refused to spawn "mysql": unsupported shell syntax: pipes/)

// Connection pinning: caller endpoints and credentials are dropped.
assert.deepEqual(mysqlClientArgs("mysql", ["-u", "evil", "-psecret", "-p", "-h", "10.0.0.1", "-P3307", "--host=x", "--port", "1", "--user=y", "--password=z", "--password", "--socket=/s", "--batch", "-e", "SELECT 1", "runtime"]), ["--sandbox", "--local-infile=0", "--batch", "-e", "SELECT 1", "runtime"])
assert.deepEqual(mysqlClientArgs("mysqldump", ["-h", "x", "--single-transaction", "--no-data", "runtime", "wp_posts"]), ["--single-transaction", "--no-data", "runtime", "wp_posts"])
// Only exact allowlisted options pass: host-reaching options and their prefix abbreviations are refused.
for (const [client, args] of [
  ["mysql", ["--defaults-file=/etc/x"]],
  ["mysql", ["--no-defaults"]],
  ["mysql", ["--pager=sh"]],
  ["mysql", ["--tee=/tmp/x"]],
  ["mysql", ["--local-infile=1"]],
  ["mysql", ["--init-command=SELECT 1"]],
  ["mysql", ["--plugin-dir=/tmp"]],
  ["mysql", ["--default-auth=x"]],
  ["mysql", ["--sandbox=0"]],
  ["mysql", ["--batc"]],
  ["mysqldump", ["--result-file=/tmp/x"]],
  ["mysqldump", ["--res=/tmp/x"]],
  ["mysqldump", ["-r", "/tmp/x"]],
  ["mysqldump", ["--tab=/tmp"]],
  ["mysqldump", ["-T/tmp"]],
  ["mysqldump", ["--log-error=/tmp/x"]],
  ["mysqldump", ["-dr/tmp/x"]],
] as const) {
  assert.throws(() => mysqlClientArgs(client, [...args]), /not available through the host MySQL client boundary/, `${client} ${args.join(" ")} is refused`)
}
assert.equal(mysqlClientOptionFile({ host: "127.0.0.1", port: "3306", user: "root", password: "a\"b\\c" }), "[client]\nhost=\"127.0.0.1\"\nport=3306\nuser=\"root\"\npassword=\"a\\\"b\\\\c\"\nprotocol=TCP\n")

// End-to-end through the handler with a fake host client and a fake VFS.
const directory = await mkdtemp(join(tmpdir(), "wp-codebox-host-mysql-spawn-"))
const previousPath = process.env.PATH
try {
  const fakeClient = join(directory, "mariadb")
  const record = join(directory, "record.txt")
  await writeFile(fakeClient, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(record)}\ncat "\${1#--defaults-file=}" >> ${JSON.stringify(record)}\nprintf 'stdin:'\ncat\necho 'warning' >&2\nexit 3\n`)
  await chmod(fakeClient, 0o755)
  for (const alias of ["mysql", "mysqldump", "mariadb-dump"]) await symlink(fakeClient, join(directory, alias))
  process.env.PATH = `${directory}:${previousPath ?? ""}`
  const files = new Map<string, Uint8Array>([["/work/import.sql", Buffer.from("CREATE TABLE t (id INT);")]])
  const php = {
    cwd: () => "/work",
    fileExists: (path: string) => files.has(path),
    readFileAsBuffer: (path: string) => files.get(path)!,
    writeFile: (path: string, data: Uint8Array) => { files.set(path, data) },
  }
  let sandboxedCalls = 0
  const handler = createHostSpawnHandler(function () { sandboxedCalls += 1; return "sandboxed" }, policy!)
  const run = async (command: string, options?: { cwd?: string }) => {
    const child = handler.call(php, command, [], options) as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: { end(): void } }
    // proc_open() (a cwd is passed) owns the child's stdin; this caller writes nothing and closes it.
    if (options?.cwd !== undefined) child.stdin.end()
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (data: Uint8Array) => { stdout += Buffer.from(data).toString() })
    child.stderr.on("data", (data: Uint8Array) => { stderr += Buffer.from(data).toString() })
    let spawned = false
    child.on("spawn", () => { spawned = true })
    const code = await new Promise<number>((resolve) => child.on("exit", resolve))
    assert.equal(spawned, true, "php-wasm requires a spawn event before exit")
    return { code, stdout, stderr }
  }

  const imported = await run("mysql -u attacker -pnope -h 10.9.9.9 runtime < import.sql 2>&1")
  assert.equal(imported.code, 3, "exit status passes through")
  assert.equal(imported.stdout, "stdin:CREATE TABLE t (id INT);warning\n", "stdin redirection and 2>&1 pass through")
  const recorded = await readFile(record, "utf8")
  assert.match(recorded, /^--defaults-file=.*client\.cnf\n--sandbox\n--local-infile=0\nruntime\n\[client\]\nhost="127\.0\.0\.1"\nport=33060\nuser="runtime"\npassword="s3cr\\"et"\nprotocol=TCP\n$/, "the client is pinned to the run's database service")

  const redirected = await run("mysqldump runtime > /work/dump.sql", { cwd: "/work" })
  assert.equal(redirected.code, 3)
  assert.equal(redirected.stdout, "")
  assert.equal(redirected.stderr, "warning\n")
  assert.equal(Buffer.from(files.get("/work/dump.sql")!).toString(), "stdin:", "stdout redirection writes into the VFS")

  const missing = await run("mysql runtime < /work/missing.sql")
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /missing\.sql: No such file or directory/)

  const refused = await run("curl https://example.com 2>&1")
  assert.equal(refused.code, 127)
  assert.match(refused.stdout, /refused to spawn "curl"/)

  process.env.PATH = join(directory, "empty")
  const notInstalled = await run("mysql -e 'SELECT 1'")
  assert.equal(notInstalled.code, 127)
  assert.match(notInstalled.stderr, /not found on the host PATH/)

  assert.equal(handler.call(php, "php -v", [], {}), "sandboxed")
  assert.equal(sandboxedCalls, 1)
} finally {
  process.env.PATH = previousPath
  await rm(directory, { recursive: true, force: true })
}

console.log("host MySQL client spawn handler tests passed")
