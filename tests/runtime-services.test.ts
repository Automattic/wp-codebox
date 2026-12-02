import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { runRecipeBuildCommand } from "../packages/cli/src/commands/recipe-build.ts"
import { executeRuntimeServiceProcess, linuxProcessGroupHasLiveMembers, parseLoopbackPort, provisionRuntimeServices, provisionRuntimeServicesForRecipe, RuntimeServiceProvisionError, runtimeServiceEvidenceFromError, runtimeServicePlan, waitForMysqlProtocol, type RuntimeServiceDependencies } from "../packages/cli/src/runtime-services.ts"
import { planWorkspaceRecipe } from "../packages/cli/src/recipe-dry-run.ts"
import { cleanupRecipePreparedSources, prepareRecipeExtraPlugins, recipeSource } from "../packages/cli/src/recipe-sources.ts"
import { executeSmtpSinkRecipeOperation } from "../packages/cli/src/smtp-sink-recipe-operations.ts"
import { recipePolicy, validateWorkspaceRecipeSemantics } from "../packages/cli/src/recipe-validation.ts"
import { buildWordPressPhpunitRecipe } from "../packages/runtime-core/src/recipe-builders.ts"
import { validateWorkspaceRecipeJsonSchema, type WorkspaceRecipe, type WorkspaceRecipeRuntimeService } from "../packages/runtime-core/src/index.ts"

const service = { id: "test-db", kind: "mysql", outputs: { host: "DB_HOST", port: "DB_PORT", password: "DB_PASSWORD" } } as const
const plan = runtimeServicePlan([service])
assert.deepEqual(plan, [{ id: "test-db", kind: "mysql", provider: "docker", version: "mysql:8.4", bind: "loopback", port: "ephemeral", persistentVolume: false, storage: "tmpfs", outputs: service.outputs }])
assert.equal(parseLoopbackPort("127.0.0.1:44001\n"), 44001)
assert.throws(() => parseLoopbackPort("0.0.0.0:3306"), /loopback/)
for (const code of ["ENOENT", "ESRCH"]) {
  const vanished = Object.assign(new Error(`${code}: vanished process entry`), { code })
  assert.equal(await linuxProcessGroupHasLiveMembers(42, { entries: async () => ["100"], readStat: async () => { throw vanished } }), false, `${code} after /proc enumeration is a completed process exit`)
}
assert.equal(await linuxProcessGroupHasLiveMembers(42, { entries: async () => ["100", "101"], readStat: async (pid) => pid === "100" ? "100 (zombie) Z 1 42" : "101 (live) S 1 42" }), true, "the bounded probe continues past exited members")
for (const code of ["EACCES", "EPERM", "EIO"]) {
  const failure = Object.assign(new Error(`${code}: process stat unavailable`), { code })
  await assert.rejects(linuxProcessGroupHasLiveMembers(42, { entries: async () => ["100"], readStat: async () => { throw failure } }), (error: unknown) => error === failure, `${code} remains fatal`)
}
await assert.rejects(linuxProcessGroupHasLiveMembers(42, { entries: async () => ["100"], readStat: async () => "malformed" }), /Malformed Linux process stat/, "malformed process stat remains fatal")
const auxiliaryServices = [
  { id: "cache", kind: "redis", outputs: { host: "REDIS_HOST", port: "REDIS_PORT", url: "REDIS_URL" } },
  { id: "mail", kind: "smtp", outputs: { host: "SMTP_HOST", port: "SMTP_PORT", httpPort: "SMTP_HTTP_PORT" } },
  { id: "upstream", kind: "http", configuration: { responseStatus: 503, responseBody: "unavailable" }, outputs: { url: "FIXTURE_URL" } },
] satisfies WorkspaceRecipe["inputs"] extends { services?: infer T } ? NonNullable<T> : never
assert.deepEqual(runtimeServicePlan(auxiliaryServices).map(({ kind, version }) => [kind, version]), [["redis", "redis:7.4-alpine"], ["smtp", "axllent/mailpit:v1.27"], ["http", "hashicorp/http-echo:1.0"]])

const valid = validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [service] }, workflow: { steps: [{ command: "wordpress.run-php" }] } })
assert.equal(valid.valid, true)
const aliasedPortService: WorkspaceRecipeRuntimeService = { ...service, outputs: { ...service.outputs, port: ["DB_PORT", "TC_MYSQL_PORT"] } }
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [aliasedPortService] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
const aliasedPasswordService: WorkspaceRecipeRuntimeService = { ...service, outputs: { ...service.outputs, password: ["MYSQL_PASSWORD", "DB_PASSWORD"] } }
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [aliasedPasswordService] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [{ ...service, outputs: { port: [] } }] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, false)
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [{ ...service, outputs: { port: ["DB_PORT", "DB_PORT"] } }] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, false)
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: auxiliaryServices }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
const unsafe = validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [{ ...service, outputs: { port: "bad-name" } }] }, workflow: { steps: [{ command: "wordpress.run-php" }] } })
assert.equal(unsafe.valid, false)
const emptyRootService = { ...service, configuration: { rootAuthentication: "empty-password" as const } }
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [emptyRootService] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
const indexedForeignKeyService = { ...service, configuration: { foreignKeyTargetPolicy: "indexed" as const } }
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [indexedForeignKeyService] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
const diskStorageService = { ...service, configuration: { storage: "disk" as const } }
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [diskStorageService] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
assert.deepEqual(runtimeServicePlan([diskStorageService])[0]?.storage, "disk")
const mariaDbService = { ...service, configuration: { engine: "mariadb" as const, rootAuthentication: "empty-password" as const } }
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [mariaDbService] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, true)
assert.equal(runtimeServicePlan([mariaDbService])[0]?.version, "mariadb:11.4")
assert.equal(validateWorkspaceRecipeJsonSchema({ schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [{ ...service, configuration: { foreignKeyTargetPolicy: "anything" } }] }, workflow: { steps: [{ command: "wordpress.run-php" }] } }).valid, false)
assert.deepEqual(buildWordPressPhpunitRecipe({ pluginSlug: "example", services: [emptyRootService] }).inputs?.services, [emptyRootService])
const mysqlPhpunitRecipe = buildWordPressPhpunitRecipe({ pluginSlug: "example", databaseType: "mysql" })
assert.deepEqual(mysqlPhpunitRecipe.inputs?.services, [{ id: "wordpress-database", kind: "mysql", outputs: { host: "DB_HOST", port: "DB_PORT", username: "DB_USER", password: "DB_PASSWORD", database: "DB_NAME" } }])
assert.ok(mysqlPhpunitRecipe.workflow.steps[0].args?.includes("database-type=mysql"))
const mysqlWithExplicitPortAliases = buildWordPressPhpunitRecipe({
  pluginSlug: "example",
  databaseType: "mysql",
  services: [{ id: "mysql", kind: "mysql", outputs: { port: ["DB_PORT", "TC_MYSQL_PORT"] } }],
})
assert.deepEqual(mysqlWithExplicitPortAliases.inputs?.services, [{
  id: "mysql",
  kind: "mysql",
  outputs: { host: "DB_HOST", port: ["DB_PORT", "TC_MYSQL_PORT"], username: "DB_USER", password: "DB_PASSWORD", database: "DB_NAME" },
}], "canonical MySQL outputs retain explicit aliases")
assert.throws(
  () => buildWordPressPhpunitRecipe({ pluginSlug: "example", databaseType: "mysql", services: [{ id: "mysql", kind: "mysql", outputs: { host: "DB_PORT" } }] }),
  /MySQL service output host conflicts with canonical port binding DB_PORT/,
)
const sqlitePhpunitRecipe = buildWordPressPhpunitRecipe({ pluginSlug: "example" })
assert.equal(sqlitePhpunitRecipe.inputs?.services, undefined)
assert.equal(sqlitePhpunitRecipe.workflow.steps[0].args?.some((arg) => arg.startsWith("database-type=")), false)
const mdiProvenance = JSON.parse(await readFile("runtime-overlays/mdi-native/provenance.json", "utf8"))
assert.equal(mdiProvenance.schema, "wp-codebox/mdi-native-overlay-provenance/v1")
assert.equal(mdiProvenance.repository, "Automattic/markdown-database-integration")
assert.match(mdiProvenance.revision, /^[a-f0-9]{40}$/)
assert.match(mdiProvenance.sha256, /^[a-f0-9]{64}$/)
assert.equal(mdiProvenance.archive, `markdown-database-integration-${mdiProvenance.revision.slice(0, 7)}.zip`)
assert.equal(recipeSource("wp-codebox:mdi-native").resolvedUrl, resolve("runtime-overlays/mdi-native", mdiProvenance.archive))
const mdiPhpunitRecipe = buildWordPressPhpunitRecipe({ pluginSlug: "example", databaseType: "mdi-native" })
assert.equal(mdiPhpunitRecipe.runtime?.databaseSetup, "custom-drop-in")
assert.equal(mdiPhpunitRecipe.inputs?.services, undefined)
assert.ok(mdiPhpunitRecipe.workflow.steps[0].args?.includes("database-type=mdi-native"))
assert.deepEqual(mdiPhpunitRecipe.inputs?.extra_plugins?.at(-1), {
  source: "wp-codebox:mdi-native",
  sha256: mdiProvenance.sha256,
  slug: "markdown-database-integration",
  pluginFile: "markdown-database-integration/markdown-database-integration.php",
  activate: false,
  metadata: { phase: "pre-install", databaseDropIn: true, revision: mdiProvenance.revision },
})
const preparedMdiPlugins = await prepareRecipeExtraPlugins(mdiPhpunitRecipe, process.cwd())
try {
  await readFile(join(preparedMdiPlugins[0]!.source, "markdown-database-integration.php"), "utf8")
} finally {
  await cleanupRecipePreparedSources([], preparedMdiPlugins)
}
const candidateMdiSource = "/tmp/markdown-database-integration"
const candidateMdiRecipe = buildWordPressPhpunitRecipe({
  pluginSlug: "example",
  databaseType: "mdi-native",
  extra_plugins: [{
    source: candidateMdiSource,
    slug: "markdown-database-integration",
    sha256: "0123456789abcdef",
    activate: true,
    metadata: { revision: "548042c47efac724d13d25744765dbc65a851b20" },
  }],
})
assert.deepEqual(candidateMdiRecipe.inputs?.extra_plugins, [{
  source: candidateMdiSource,
  slug: "markdown-database-integration",
  sha256: "0123456789abcdef",
  pluginFile: "markdown-database-integration/markdown-database-integration.php",
  activate: false,
  metadata: { revision: "548042c47efac724d13d25744765dbc65a851b20", phase: "pre-install", databaseDropIn: true },
}])
assert.throws(
  () => buildWordPressPhpunitRecipe({
    pluginSlug: "example",
    databaseType: "mdi-native",
    extra_plugins: [
      { source: "/tmp/one", slug: "markdown-database-integration" },
      { source: "/tmp/two", slug: "markdown-database-integration" },
    ],
  }),
  /at most one markdown-database-integration extra plugin source/,
)
assert.throws(
  () => buildWordPressPhpunitRecipe({
    pluginSlug: "example",
    databaseType: "mdi-native",
    extra_plugins: [{ source: "/tmp/mdi", slug: "markdown-database-integration", loadAs: "mu-plugin" }],
  }),
  /must use loadAs=plugin/,
)
assert.equal(buildWordPressPhpunitRecipe({ pluginSlug: "example", wordpressInstallMode: "do-not-attempt-installing" }).runtime?.wordpressInstallMode, "do-not-attempt-installing")
const builderDirectory = await mkdtemp(join(tmpdir(), "wp-codebox-phpunit-builder-"))
try {
  const optionsPath = join(builderDirectory, "options.json")
  const recipePath = join(builderDirectory, "recipe.json")
  await writeFile(optionsPath, JSON.stringify({
    pluginSlug: "example",
    phpVersion: "8.3",
    databaseType: "mysql",
    extensions: [{ manifest: "./sodium/manifest.json" }],
    backendPackage: { kind: "playground", source: "./playground-cli", package: "@wp-playground/cli" },
    testRoot: "/home/example/bin/tests/core",
    phpunitXml: "/home/example/bin/tests/core/phpunit.xml",
  }))
  assert.equal(await runRecipeBuildCommand(["phpunit", "--options", optionsPath, "--output", recipePath]), 0)
  const builtRecipe = JSON.parse(await readFile(recipePath, "utf8")) as WorkspaceRecipe
  assert.ok(builtRecipe.workflow.steps[0].args?.includes("test-root=/home/example/bin/tests/core"))
  assert.ok(builtRecipe.workflow.steps[0].args?.includes("phpunit-xml=/home/example/bin/tests/core/phpunit.xml"))
  assert.equal(builtRecipe.runtime?.phpVersion, "8.3")
  assert.equal(builtRecipe.inputs?.services?.[0]?.kind, "mysql")
  assert.ok(builtRecipe.workflow.steps[0].args?.includes("database-type=mysql"))
  assert.deepEqual(builtRecipe.runtime?.extensions, [{ manifest: "./sodium/manifest.json" }])
  assert.deepEqual(builtRecipe.runtime?.backendPackage, { kind: "playground", source: "./playground-cli", package: "@wp-playground/cli" })

  await writeFile(optionsPath, JSON.stringify({ pluginSlug: "example" }))
  assert.equal(await runRecipeBuildCommand(["phpunit", "--options", optionsPath, "--output", recipePath]), 0)
  const defaultRecipe = JSON.parse(await readFile(recipePath, "utf8")) as WorkspaceRecipe
  assert.ok(defaultRecipe.workflow.steps[0].args?.includes("test-root=/wordpress/wp-content/plugins/example/tests"))
  assert.ok(defaultRecipe.workflow.steps[0].args?.includes("phpunit-xml=/wordpress/wp-content/plugins/example/phpunit.xml.dist"))
} finally {
  await rm(builderDirectory, { recursive: true, force: true })
}
const recipe: WorkspaceRecipe = { schema: "wp-codebox/workspace-recipe/v1", inputs: { services: [service] }, workflow: { steps: [{ command: "wordpress.run-php", args: ["code=echo 'ok';"] }] } }
assert.deepEqual(await validateWorkspaceRecipeSemantics(recipe, "recipe.json"), [])
assert.equal(recipePolicy({ ...recipe, workflow: { steps: [{ command: "host/unknown", args: [] }] } }).commands.includes("host/unknown"), true, "unknown host commands remain policy-checked")
assert.deepEqual(
  (await validateWorkspaceRecipeSemantics({ ...recipe, workflow: { steps: [{ command: "host/smtp.inspect", args: ["service=mail", "unexpected=value", "recipient-label=api_key"] }] } }, "recipe.json")).map((issue) => issue.code).sort(),
  ["unknown-smtp-operation-arg", "unsafe-smtp-recipient-label"],
)
const dryRun = await planWorkspaceRecipe(recipe, process.cwd(), { recipePath: "recipe.json" }, {
  defaultWordPressVersion: "latest",
  resolveExecutionSpec: async (step) => ({ command: step.command, args: step.args ?? [] }),
})
assert.deepEqual(dryRun.services, plan)
const collisions: WorkspaceRecipe = {
  ...recipe,
  distribution: { name: "fixture", wordpress: { root: "/wordpress" }, env: { DB_HOST: "distribution" } },
  inputs: { runtimeEnv: { DB_PORT: "3306" }, secretEnv: ["DB_PASSWORD"], services: [service] },
}
assert.deepEqual(
  (await validateWorkspaceRecipeSemantics(collisions, "recipe.json")).map((issue) => issue.code),
  ["runtime-service-secret-target-collision", "duplicate-runtime-service-env", "duplicate-runtime-service-env", "duplicate-runtime-service-env"],
)

const server = createServer((socket) => socket.end(Buffer.from([1, 0, 0, 0, 10])))
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
assert.ok(address && typeof address !== "string")
await waitForMysqlProtocol("127.0.0.1", address.port, 250)
await new Promise<void>((resolve) => server.close(() => resolve()))
await assert.rejects(waitForMysqlProtocol("127.0.0.1", address.port, 25), /readiness timed out/)

const closingServer = createServer((socket) => socket.end())
await new Promise<void>((resolve) => closingServer.listen(0, "127.0.0.1", resolve))
const closingAddress = closingServer.address()
assert.ok(closingAddress && typeof closingAddress !== "string")
await assert.rejects(waitForMysqlProtocol("127.0.0.1", closingAddress.port, 25), /readiness timed out/, "a pre-handshake close remains retryable instead of leaving an unsettled promise")
await new Promise<void>((resolve) => closingServer.close(() => resolve()))

const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv; signal?: AbortSignal }> = []
const dependencies: RuntimeServiceDependencies = {
  randomBytes: (size) => Buffer.alloc(size, 7),
  async execute(_command, args, options) {
    calls.push({ args, env: options.env, signal: options.signal })
    if (args[0] === "port") return { stdout: "127.0.0.1:41001\n" }
    return { stdout: "" }
  },
  async waitForReady() {},
}
const provisioned = await provisionRuntimeServices([service], { dependencies })
const provisionedPassword = Buffer.alloc(24, 7).toString("base64url")
assert.equal(provisioned.env.DB_PORT, "41001")
assert.equal(provisioned.env.DB_PASSWORD, undefined, "password is excluded from the non-secret output channel")
assert.equal(provisioned.secretEnv.DB_PASSWORD, provisionedPassword)
assert.deepEqual(provisioned.secretEnvTargets, { DB_PASSWORD: "DB_PASSWORD" })
const aliasedProvisioned = await provisionRuntimeServices([aliasedPortService], { dependencies })
assert.equal(aliasedProvisioned.env.DB_PORT, "41001")
assert.equal(aliasedProvisioned.env.TC_MYSQL_PORT, "41001")
await aliasedProvisioned.release()
const aliasedPasswordProvisioned = await provisionRuntimeServices([aliasedPasswordService], { dependencies })
assert.equal(aliasedPasswordProvisioned.secretEnv.MYSQL_PASSWORD, provisionedPassword)
assert.equal(aliasedPasswordProvisioned.secretEnv.DB_PASSWORD, provisionedPassword)
assert.deepEqual(aliasedPasswordProvisioned.secretEnvTargets, { DB_PASSWORD: "DB_PASSWORD" })
await aliasedPasswordProvisioned.release()
const runCall = calls.find((call) => call.args[0] === "run")
assert.ok(runCall?.args.includes("MYSQL_PASSWORD"))
assert.ok(runCall?.args.includes("127.0.0.1::3306"), "Docker publishes MySQL on a loopback ephemeral port")
assert.deepEqual(runCall?.args.slice(runCall.args.indexOf("--tmpfs"), runCall.args.indexOf("--tmpfs") + 2), ["--tmpfs", "/var/lib/mysql"])
assert.equal(runCall?.args.includes("--volume") || runCall?.args.includes("--mount"), false, "Docker uses no persistent volume")
assert.equal(runCall?.args.some((arg) => arg.includes(provisionedPassword)), false, "credentials never enter Docker argv")
const readinessCall = calls.find((call) => call.args[0] === "exec")
assert.ok(readinessCall?.args.includes("mysql"), "MySQL readiness authenticates against the initialized database")
assert.equal(readinessCall?.args.some((arg) => arg.includes(provisionedPassword)), false, "readiness credentials never enter Docker argv")
assert.equal(readinessCall?.env?.MYSQL_PWD, provisionedPassword, "readiness credentials use the child environment")
assert.equal(JSON.stringify(provisioned.evidence).includes(provisionedPassword), false, "credentials never enter evidence")
assert.equal(runCall?.env?.DOCKER_HOST, process.env.DOCKER_HOST, "Docker provider context is preserved")
assert.equal(calls[0]?.args[0], "image", "the provider checks the image before starting the service")
await provisioned.release()
await provisioned.release()
assert.equal(calls.filter((call) => call.args[0] === "rm").length, 3, "each service is released exactly once")
assert.deepEqual(calls.find((call) => call.args[0] === "rm")?.args.slice(0, 3), ["rm", "--force", "--volumes"])

const diskCalls: Array<{ args: string[] }> = []
const diskProvisioned = await provisionRuntimeServices([diskStorageService], { dependencies: {
  ...dependencies,
  async execute(command, args, options) {
    diskCalls.push({ args })
    return await dependencies.execute(command, args, options)
  },
} })
assert.deepEqual(diskProvisioned.evidence[0]?.storage, "disk")
const diskRunCall = diskCalls.find((call) => call.args[0] === "run")
assert.deepEqual(diskRunCall?.args.slice(diskRunCall.args.indexOf("--mount"), diskRunCall.args.indexOf("--mount") + 2), ["--mount", "type=volume,destination=/var/lib/mysql"])
assert.equal(diskRunCall?.args.includes("--tmpfs"), false, "disk storage does not allocate a tmpfs datadir")
await diskProvisioned.release()
assert.deepEqual(diskCalls.find((call) => call.args[0] === "rm")?.args.slice(0, 3), ["rm", "--force", "--volumes"], "release removes anonymous Docker volumes")

const missingProviderDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  execute: async (_command, args, options) => await executeRuntimeServiceProcess("wp-codebox-provider-command-that-does-not-exist", args, options),
}
await assert.rejects(provisionRuntimeServices([service], { dependencies: missingProviderDependencies }), (error: unknown) => {
  assert.ok(error instanceof RuntimeServiceProvisionError)
  assert.deepEqual(error.evidence[0]?.diagnostic, {
    code: "provider-unavailable",
    command: "docker",
    cause: { code: "ENOENT", message: "Provider command executable was not found" },
  })
  return true
})
const missingProviderChild = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
  import { executeRuntimeServiceProcess } from "./packages/cli/src/runtime-services.ts";
  await executeRuntimeServiceProcess("wp-codebox-provider-command-that-does-not-exist", [], { timeout: 300_000 }).catch(() => undefined);
`], { cwd: process.cwd(), encoding: "utf8", timeout: 5_000 })
assert.equal(missingProviderChild.error, undefined, `spawn ENOENT child exits without retaining its process timeout: ${missingProviderChild.error?.message ?? ""}`)
assert.equal(missingProviderChild.status, 0, missingProviderChild.stderr)

const failedStartDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    if (args[0] === "run") throw new Error("provider start failed")
    return dependencies.execute(command, args, options)
  },
}
await assert.rejects(provisionRuntimeServices([service], { dependencies: failedStartDependencies }), (error: unknown) => error instanceof RuntimeServiceProvisionError && error.evidence[0]?.diagnostic?.code === "provision-failed")

const failedReadinessDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async waitForReady() { throw new Error("provider readiness failed") },
}
await assert.rejects(provisionRuntimeServices([service], { dependencies: failedReadinessDependencies }), (error: unknown) => error instanceof RuntimeServiceProvisionError && error.evidence[0]?.diagnostic?.code === "readiness-failed")

const unavailableDuringReadinessDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    if (args[0] === "exec" || args[0] === "rm") return await executeRuntimeServiceProcess("wp-codebox-provider-command-that-does-not-exist", args, options)
    return dependencies.execute(command, args, options)
  },
}
await assert.rejects(provisionRuntimeServices([service], { dependencies: unavailableDuringReadinessDependencies }), (error: unknown) => {
  assert.ok(error instanceof RuntimeServiceProvisionError)
  assert.equal(error.evidence[0]?.diagnostic?.code, "provider-unavailable", "cleanup failure does not replace the primary provider failure")
  assert.equal(error.evidence[0]?.teardown, "failed", "failed cleanup remains visible in service evidence")
  return true
})

let ordinaryReadinessAttempts = 0
const retryingReadinessDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    if (args[0] === "exec" && ordinaryReadinessAttempts++ === 0) throw new Error("provider readiness command failed")
    return dependencies.execute(command, args, options)
  },
}
const retriedReadiness = await provisionRuntimeServices([service], { dependencies: retryingReadinessDependencies })
assert.equal(ordinaryReadinessAttempts, 2, "ordinary Docker readiness failures remain retryable")
await retriedReadiness.release()

const emptyRootCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
const emptyRootDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    emptyRootCalls.push({ args, env: options.env })
    return dependencies.execute(command, args, options)
  },
}
const emptyRoot = await provisionRuntimeServices([emptyRootService], { dependencies: emptyRootDependencies })
const emptyRootRun = emptyRootCalls.find((call) => call.args[0] === "run")
assert.ok(emptyRootRun?.args.includes("MYSQL_ALLOW_EMPTY_PASSWORD"), "empty root auth is explicit in the provider plan")
assert.equal(emptyRootRun?.args.includes("MYSQL_ROOT_PASSWORD"), false)
assert.equal(emptyRootRun?.env?.MYSQL_ALLOW_EMPTY_PASSWORD, "yes")
assert.equal(emptyRootRun?.env?.MYSQL_ROOT_PASSWORD, undefined)
await emptyRoot.release()

const indexedForeignKeyCalls: Array<{ args: string[] }> = []
const indexedForeignKeyDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    indexedForeignKeyCalls.push({ args })
    return dependencies.execute(command, args, options)
  },
}
const indexedForeignKey = await provisionRuntimeServices([indexedForeignKeyService], { dependencies: indexedForeignKeyDependencies })
const indexedForeignKeyRun = indexedForeignKeyCalls.find((call) => call.args[0] === "run")
assert.deepEqual(indexedForeignKeyRun?.args.slice(-2), ["mysql:8.4", "--restrict-fk-on-non-standard-key=OFF"], "indexed foreign-key targets opt into the MySQL compatibility mode")
await indexedForeignKey.release()

const auxiliaryCalls: string[][] = []
let smtpMessages: unknown[] = [
  { ID: "first", To: [{ Address: "person@example.test" }], Subject: "Reset your password" },
  { ID: "second", To: [{ Address: "person@example.test" }], Subject: "Reset your password" },
]
let smtpUnavailable = false
let smtpApiReadinessFailures = 1
const smtpLinks: Record<string, string[]> = {
  first: ["http://localhost:41001/reset/token-secret"],
  second: ["https://example.test/reset/token-secret"],
}
const smtpProviderRequests: string[] = []
const auxiliaryDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    auxiliaryCalls.push(args)
    return await dependencies.execute(command, args, options)
  },
  async request(url, options) {
    smtpProviderRequests.push(url)
    if (smtpUnavailable) throw new Error("sink unavailable")
    if (options.method === "DELETE") { smtpMessages = []; return { status: 200, body: "ok" } }
    if (smtpApiReadinessFailures-- > 0) return { status: 503, body: "starting" }
    const detailId = url.match(/\/message\/([^/]+)$/)?.[1]
    if (detailId) return { status: 200, body: JSON.stringify({ ID: detailId, HTML: (smtpLinks[detailId] ?? []).map((URL) => `<a href="${URL}">link</a>`).join(""), Text: (smtpLinks[detailId] ?? []).join("\n") }) }
    return { status: 200, body: JSON.stringify({ total: smtpMessages.length, messages: smtpMessages }) }
  },
}
const auxiliary = await provisionRuntimeServices(auxiliaryServices, { dependencies: auxiliaryDependencies })
assert.equal(smtpApiReadinessFailures < 0, true, "SMTP inspection API readiness retries independently after SMTP is reachable")
assert.equal(auxiliary.env.REDIS_URL, "redis://127.0.0.1:41001")
assert.equal(auxiliary.env.FIXTURE_URL, "http://127.0.0.1:41001")
assert.equal((await auxiliary.control("cache", "pause")).status, "applied")
assert.equal((await auxiliary.control("cache", "resume")).status, "applied")
assert.equal((await auxiliary.control("cache", "stop")).status, "applied")
assert.equal((await auxiliary.control("cache", "start")).status, "applied")
assert.equal((await auxiliary.control("cache", "flush")).status, "applied")
assert.equal((await auxiliary.control("mail", "restart")).status, "applied")
assert.equal((await auxiliary.control("upstream", "latency", { milliseconds: 50 })).status, "unsupported")
assert.ok(auxiliaryCalls.some((args) => args.includes("redis:7.4-alpine")))
assert.ok(auxiliaryCalls.some((args) => args.includes("axllent/mailpit:v1.27")))
assert.ok(auxiliaryCalls.some((args) => args.includes("hashicorp/http-echo:1.0")))
assert.equal(auxiliary.evidence.find((item) => item.id === "cache")?.controls?.length, 5)
const inspectedMail = await auxiliary.inspectSmtpSink("mail", { limit: 1, recipient: "person@example.test", recipientLabel: "account", subjectMarker: "Reset", linkMarker: "/reset/" })
assert.equal(inspectedMail.count, 2)
assert.equal(inspectedMail.returned, 1)
assert.equal(inspectedMail.truncated, true)
assert.deepEqual(inspectedMail.messages[0]?.recipientLabels, ["account"])
assert.equal(inspectedMail.messages[0]?.subjectMarkerMatched, true)
assert.equal(inspectedMail.messages[0]?.linkMarkerMatched, true)
assert.equal(JSON.stringify(inspectedMail).includes("person@example.test"), false)
assert.equal(JSON.stringify(inspectedMail).includes("token-secret"), false)
assert.equal(JSON.stringify(inspectedMail).includes("41001"), false)
assert.equal(smtpProviderRequests.every((url) => /^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/(messages(?:\?[^/]*)?|message\/[^/]+)$/.test(url)), true, "SMTP inspection uses only loopback Mailpit list/detail/reset/readiness endpoints")
assert.equal(smtpProviderRequests.some((url) => url.includes("link-check") || url.includes("token-secret") || url.includes("example.test")), false, "message URLs never become provider requests")
smtpUnavailable = true
await assert.rejects(auxiliary.inspectSmtpSink("mail"), /sink unavailable/)
smtpUnavailable = false
assert.equal((await auxiliary.control("mail", "restart")).status, "applied", "recovery verifies the inspection API after SMTP restart")
assert.deepEqual(await auxiliary.resetSmtpSink("mail"), { schema: "wp-codebox/smtp-sink-reset/v1", serviceId: "service-1", reset: true })
const emptyMail = await auxiliary.inspectSmtpSink("mail")
assert.deepEqual(emptyMail.messages, [])
assert.equal(emptyMail.count, 0)
smtpMessages = [{ ID: "single", To: [{ Address: "other@example.test" }], Subject: "Welcome", Links: [] }]
assert.equal((await auxiliary.inspectSmtpSink("mail", { limit: 1 })).returned, 1)
const recipeInspection = await executeSmtpSinkRecipeOperation({ command: "host/smtp.inspect", args: ["service=mail", "recipient=other@example.test", "recipient-label=other", "subject-marker=Welcome secret", "link-marker=/token-secret"] }, auxiliary)
assert.equal(recipeInspection.execution.stdout.includes("other@example.test"), false)
assert.equal(recipeInspection.evidenceArgs.some((argument) => argument.includes("other@example.test")), false)
assert.equal(recipeInspection.evidenceArgs.some((argument) => argument.includes("Welcome secret") || argument.includes("token-secret") || argument === "service=mail"), false)
assert.equal(auxiliary.evidence.find((item) => item.id === "mail")?.operations?.length, 6)
await assert.rejects(auxiliary.inspectSmtpSink("mail", { limit: 101 }), /1 through 100/)
await auxiliary.release()

const mariaDbCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
const mariaDbDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    mariaDbCalls.push({ args, env: options.env })
    return dependencies.execute(command, args, options)
  },
}
const mariaDb = await provisionRuntimeServices([mariaDbService], { dependencies: mariaDbDependencies })
const mariaDbRun = mariaDbCalls.find((call) => call.args[0] === "run")
const mariaDbReadiness = mariaDbCalls.find((call) => call.args[0] === "exec")
assert.ok(mariaDbRun?.args.includes("mariadb:11.4"))
assert.ok(mariaDbReadiness?.args.includes("mariadb"), "MariaDB readiness uses the image client")
assert.ok(mariaDbRun?.args.includes("MARIADB_ALLOW_EMPTY_ROOT_PASSWORD"))
assert.equal(mariaDbRun?.env?.MARIADB_ALLOW_EMPTY_ROOT_PASSWORD, "yes")
assert.equal(mariaDbRun?.env?.MYSQL_ALLOW_EMPTY_PASSWORD, undefined)
await mariaDb.release()

const interruptedAfterProvision = new AbortController()
const provisionedBeforeAbort = await provisionRuntimeServices([service], { dependencies, signal: interruptedAfterProvision.signal })
interruptedAfterProvision.abort()
await provisionedBeforeAbort.release()
const cleanupCall = calls.filter((call) => call.args[0] === "rm").at(-1)
assert.equal(cleanupCall?.signal, undefined, "teardown has an independent cleanup context after interruption")

let finishLateProvisioning: (() => void) | undefined
let lateRemoval = false
const lateDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    if (args[0] === "run") await new Promise<void>((resolve) => { finishLateProvisioning = resolve })
    if (args[0] === "rm") lateRemoval = true
    return dependencies.execute(command, args, options)
  },
}
const guardedProvisioning = provisionRuntimeServicesForRecipe([service], async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 5))
  throw new Error("recipe timeout")
}, { dependencies: lateDependencies })
while (!finishLateProvisioning) await new Promise<void>((resolve) => setTimeout(resolve, 1))
finishLateProvisioning()
await assert.rejects(guardedProvisioning, /recipe timeout/)
assert.equal(lateRemoval, true, "a timeout waits for and tears down late provisioning")

const absentDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(command, args, options) {
    if (args[0] === "rm") {
      const error = new Error("docker rm failed") as Error & { stderr: string }
      error.stderr = `Error response from daemon: No such container: fixture`
      throw error
    }
    return dependencies.execute(command, args, options)
  },
}
const alreadyAbsent = await provisionRuntimeServices([service], { dependencies: absentDependencies })
await alreadyAbsent.release()
assert.equal(alreadyAbsent.evidence[0]?.teardown, "completed", "an already absent container is idempotently released")

let failedCleanup = false
const failingDependencies: RuntimeServiceDependencies = {
  ...dependencies,
  async execute(_command, args, options) {
    if (args[0] === "port") return { stdout: "127.0.0.1:41001\n" }
    if (args[0] === "rm") { failedCleanup = true; throw new Error("remove failed") }
    return dependencies.execute("docker", args, options)
  },
  async waitForReady() { throw new Error("not ready") },
}
await assert.rejects(provisionRuntimeServices([service], { dependencies: failingDependencies }), (error: unknown) => {
  assert.ok(error instanceof RuntimeServiceProvisionError)
  assert.equal(error.evidence[0]?.readiness, "failed")
  assert.equal(error.evidence[0]?.teardown, "failed")
  assert.equal(error.evidence[0]?.diagnostic?.code, "teardown-failed")
  return true
})
assert.equal(failedCleanup, true)

const controller = new AbortController()
controller.abort()
await assert.rejects(provisionRuntimeServices([service], { dependencies, signal: controller.signal }), (error: unknown) => error instanceof RuntimeServiceProvisionError && error.evidence[0]?.diagnostic?.code === "interrupted")

const nestedEvidence = [{ id: "nested", kind: "mysql", provider: "test", version: "test", readiness: "failed", lifecycle: "failed" }] satisfies import("../packages/cli/src/runtime-services.ts").RuntimeServiceEvidence[]
const nestedError = new Error("phase failed", { cause: new RuntimeServiceProvisionError("service failed", nestedEvidence) })
assert.equal(runtimeServiceEvidenceFromError(nestedError), nestedEvidence, "phase wrappers retain structured service evidence")
console.log("runtime services tests passed")
