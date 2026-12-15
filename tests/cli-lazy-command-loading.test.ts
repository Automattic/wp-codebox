import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// Fast CLI paths must route before loading command modules. This runs the built
// CLI with a module-load hook and asserts which modules each path pulls in.

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const cliEntrypoint = join(repositoryRoot, "packages/cli/dist/index.js")
assert.ok(existsSync(cliEntrypoint), `missing built CLI at ${cliEntrypoint}; run npm run build first`)

const TRACE_PREFIX = "WP_CODEBOX_MODULE_LOAD "
const traceHooks = `
import { registerHooks } from "node:module"
registerHooks({
  load(url, context, nextLoad) {
    process.stderr.write(${JSON.stringify(TRACE_PREFIX)} + url + "\\n")
    return nextLoad(url, context)
  },
})
`

function loadedModules(args: string[]): { status: number | null; modules: string[]; stdout: string } {
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(traceHooks)}`, cliEntrypoint, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: { ...process.env, WP_CODEBOX_NO_JSPI_RESPAWN: "1" },
  })
  const modules = result.stderr
    .split("\n")
    .filter((line) => line.startsWith(TRACE_PREFIX))
    .map((line) => line.slice(TRACE_PREFIX.length))
  return { status: result.status, modules, stdout: result.stdout }
}

function cliCommandModules(modules: string[]): string[] {
  return modules
    .map((url) => /\/packages\/cli\/dist\/commands\/([^/]+)\.js$/.exec(url)?.[1])
    .filter((name): name is string => name !== undefined)
    .sort()
}

function loadsPackage(modules: string[], packageDirectory: string): boolean {
  return modules.some((url) => url.includes(`/packages/${packageDirectory}/dist/`))
}

function loadsDependency(modules: string[], dependency: string): boolean {
  return modules.some((url) => url.includes(`/node_modules/${dependency}/`))
}

const versionRun = loadedModules(["version"])
assert.equal(versionRun.status, 0)
assert.match(versionRun.stdout.trim(), /^\d+\.\d+\.\d+/)
assert.ok(versionRun.modules.some((url) => url.endsWith("/packages/cli/dist/cli-entry.js")), "module-load trace must observe the CLI entry")
assert.deepEqual(cliCommandModules(versionRun.modules), [], "version must not load any command module")
for (const unrelated of ["wordpress-runtime", "benchmark", "adversarial"]) {
  assert.ok(!versionRun.modules.some((url) => url.endsWith(`/commands/${unrelated}.js`)), `version must not load commands/${unrelated}`)
}
assert.ok(!loadsPackage(versionRun.modules, "runtime-core"), "version must not load runtime-core")
assert.ok(!loadsPackage(versionRun.modules, "runtime-playground"), "version must not load runtime-playground")

const registry = mkdtempSync(join(tmpdir(), "wp-codebox-lazy-cli-"))
try {
  for (const subcommand of ["status", "act", "observe", "network", "close"]) {
    const run = loadedModules(["browser-session", subcommand, "--registry", registry, "--session-id", "bs_missing", "--json"])
    assert.notEqual(run.status, 0, `browser-session ${subcommand} against a missing session must fail`)
    assert.deepEqual(cliCommandModules(run.modules), ["browser-session"], `browser-session ${subcommand} must load only the browser-session command module`)
    assert.ok(!loadsPackage(run.modules, "runtime-playground"), `browser-session ${subcommand} must not load runtime-playground`)
    assert.ok(!loadsDependency(run.modules, "ajv"), `browser-session ${subcommand} must not load ajv`)
  }
} finally {
  rmSync(registry, { recursive: true, force: true })
}

const helpRun = loadedModules(["help"])
assert.equal(helpRun.status, 0)
assert.match(helpRun.stdout, /^Usage:/)
assert.deepEqual(cliCommandModules(helpRun.modules), [], "help must not load any command module")

const unknownRun = loadedModules(["not-a-command", "--json"])
assert.equal(unknownRun.status, 1)
assert.equal(JSON.parse(unknownRun.stdout).diagnostics[0].code, "unknown-command")
assert.deepEqual(cliCommandModules(unknownRun.modules), [], "unknown commands must not load any command module")

console.log("cli-lazy-command-loading: ok")
