import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createHostShellSpawnHandler, resolveHostWorkingDirectory } from "../packages/runtime-playground/src/host-process-spawn-handler.js"
import { prepareHostProcessExecution } from "../packages/runtime-playground/src/host-process-execution.js"
import { normalizeRuntimeWordPressEnvironmentSpec, type RuntimeCreateSpec } from "../packages/runtime-core/src/index.js"

const root = await realpath(await mkdtemp(join(tmpdir(), "wp-codebox-host-spawn-")))
const source = join(root, "plugin")
await mkdir(join(source, "tests"), { recursive: true })

interface ChildLike extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: { write(data: string | Uint8Array): unknown; end(): void }
}

try {
  const sandboxedCalls: unknown[][] = []
  const handler = createHostShellSpawnHandler({
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DB_NAME: "runtime-db", HOME: "/host-home" },
    tempDirectory: root,
    pathMappings: [{ vfsPath: "/wordpress/wp-content/plugins/fixture", hostPath: source }],
    sandboxed: (...args) => {
      sandboxedCalls.push(args)
      return "sandboxed"
    },
  })

  // Shell semantics, the run environment and the mapped working directory reach the host.
  const shell = await run(handler('{ echo hi; false; echo "exit:$?"; } | tail -c 100; echo "$DB_NAME $HOME $TMPDIR"; pwd', [], {
    cwd: "/wordpress/wp-content/plugins/fixture/tests",
    env: { HOME: "/home/web_user", PATH: "/" },
  }) as ChildLike)
  assert.deepEqual(shell.events, ["spawn", "exit"], "spawn is emitted before exit")
  assert.equal(shell.code, 0)
  assert.equal(shell.stdout, `hi\nexit:1\nruntime-db /host-home ${root}\n${join(source, "tests")}\n`)

  // stdin, stderr and non-zero exit status stream through.
  const piped = handler("cat; echo err >&2; exit 7", [], {}) as ChildLike
  piped.stdin.write("from-stdin")
  piped.stdin.end()
  const pipedResult = await run(piped)
  assert.deepEqual([pipedResult.stdout, pipedResult.stderr, pipedResult.code], ["from-stdin", "err\n", 7])

  // A missing binary behaves like a native fork whose exec failed.
  const missing = await run(handler(["/nonexistent/wp-codebox-binary"], [], {}) as ChildLike)
  assert.deepEqual(missing.events, ["spawn", "exit"])
  assert.equal(missing.code, 127)

  // Codebox's sandbox PHP binary for PHPUnit process isolation stays in php-wasm.
  assert.equal(handler("'/internal/shared/bin/php' -d memory_limit=-1 -f /tmp/job.php", [], {}), "sandboxed")
  assert.equal(handler(["/internal/shared/bin/php", "-f", "/tmp/job.php"], [], {}), "sandboxed")
  assert.equal(sandboxedCalls.length, 2)

  assert.equal(resolveHostWorkingDirectory("/somewhere/unmapped", { tempDirectory: root, pathMappings: [] }), root)
  assert.equal(resolveHostWorkingDirectory(undefined, { tempDirectory: root, pathMappings: [] }), root)

  // Off by default; on prepares an identity-mounted per-run temp dir that is removed with the run.
  assert.equal(normalizeRuntimeWordPressEnvironmentSpec({ kind: "wordpress", version: "latest", hostProcess: "shell" }).hostProcess, "shell")
  assert.throws(() => normalizeRuntimeWordPressEnvironmentSpec({ kind: "wordpress", version: "latest", hostProcess: "mysql" }), /hostProcess must be one of: none, shell/)
  const spec = { backend: "wordpress-playground", environment: { version: "latest" }, runtimeEnv: { DB_NAME: "runtime-db" }, secretEnv: { PASS: "secret" }, secretEnvTargets: { DB_PASSWORD: "PASS" } } as unknown as RuntimeCreateSpec
  assert.equal(await prepareHostProcessExecution(spec, []), undefined)
  const prepared = await prepareHostProcessExecution({ ...spec, environment: { version: "latest", hostProcess: "shell" } } as RuntimeCreateSpec, [{ source, target: "/wordpress/wp-content/plugins/fixture" }])
  assert.ok(prepared)
  assert.equal(prepared.tempMount.hostPath, prepared.tempMount.vfsPath)
  assert.equal(prepared.iniEntries.sys_temp_dir, prepared.tempMount.hostPath)
  assert.equal(prepared.workerOptions.env.DB_PASSWORD, "secret")
  assert.ok(prepared.evidence.environmentNames.includes("DB_PASSWORD"))
  assert.doesNotMatch(JSON.stringify(prepared.evidence), /secret/, "evidence records names, never values")
  await prepared.dispose()
  await assert.rejects(realpath(prepared.tempMount.hostPath), /ENOENT/)
} finally {
  await rm(root, { recursive: true, force: true })
}

async function run(child: ChildLike): Promise<{ events: string[], code: number, stdout: string, stderr: string }> {
  const events: string[] = []
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Uint8Array) => { stdout += Buffer.from(chunk).toString() })
  child.stderr.on("data", (chunk: Uint8Array) => { stderr += Buffer.from(chunk).toString() })
  child.on("spawn", () => events.push("spawn"))
  const code = await new Promise<number>((resolve) => child.on("exit", (exitCode: number) => {
    events.push("exit")
    resolve(exitCode)
  }))
  return { events, code, stdout, stderr }
}

console.log("host process spawn handler ok")
