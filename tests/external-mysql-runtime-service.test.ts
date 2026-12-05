import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeRuntimeServiceProcess, provisionRuntimeServices, RuntimeServiceProvisionError, runtimeServicePlan, type RuntimeServiceDependencies } from "../packages/cli/src/runtime-services.ts"
import { validateRecipeRuntimePolicy, validateWorkspaceRecipeSemantics } from "../packages/cli/src/recipe-validation.ts"
import { startPlaygroundCliServer, type PlaygroundCliModule } from "../packages/runtime-playground/src/playground-cli-runner.ts"
import { bootstrapAbilityPhpCode, bootstrapPhpCode } from "../packages/runtime-playground/src/php-bootstrap.ts"
import { resolveRuntimeSecretEnvTargets, validateWorkspaceRecipeJsonSchema, type RuntimeCreateSpec, type WorkspaceRecipeRuntimeService } from "../packages/runtime-core/src/index.ts"

const adminPassword = "admin-secret-'\\-value"
const externalService: WorkspaceRecipeRuntimeService = {
  id: "external-db",
  kind: "mysql",
  configuration: {
    provider: "external",
    externalService: "database-service",
    engine: "mysql",
    hostEnv: "MYSQL_ADMIN_HOST",
    portEnv: "MYSQL_ADMIN_PORT",
    usernameEnv: "MYSQL_ADMIN_USER",
    passwordEnv: "MYSQL_ADMIN_PASSWORD",
  },
  outputs: { host: "DB_HOST", port: "DB_PORT", username: "DB_USER", password: "MYSQL_PASSWORD", database: "DB_NAME" },
}
const externalServices = [{ id: "database-service", environment: "external" as const, allowedHosts: ["database.internal:3307"], writes: "allowed-with-approval" as const }]
const policy = { network: { allowHosts: ["database.internal:3307"] }, filesystem: "sandbox" as const, commands: ["wordpress.phpunit"], secrets: "connector-scoped" as const, approvals: "on-write" as const }
const authorization = { policy, externalServices, externalServiceWritesApproved: true }
assert.deepEqual(resolveRuntimeSecretEnvTargets({ MYSQL_PASSWORD: "one", CACHE_PASSWORD: "two" }, { DB_PASSWORD: "MYSQL_PASSWORD", CACHE_AUTH: "CACHE_PASSWORD" }), { DB_PASSWORD: "one", CACHE_AUTH: "two" })
assert.throws(() => resolveRuntimeSecretEnvTargets({ MYSQL_PASSWORD: "one" }, { DB_PASSWORD: "MISSING_PASSWORD" }), /unavailable source/)

assert.equal(validateWorkspaceRecipeJsonSchema({
  schema: "wp-codebox/workspace-recipe/v1",
  inputs: { externalServices, services: [externalService] },
  workflow: { steps: [{ command: "wordpress.phpunit", args: ["database-type=mysql"] }] },
}).valid, true)
assert.equal(validateWorkspaceRecipeJsonSchema({
  schema: "wp-codebox/workspace-recipe/v1",
  inputs: { services: [{ ...externalService, configuration: { provider: "external" } }] },
  workflow: { steps: [{ command: "wordpress.phpunit" }] },
}).valid, false, "external provider configuration requires host-side credential references")
assert.deepEqual(runtimeServicePlan([externalService]), [{
  id: "external-db",
  kind: "mysql",
  provider: "external",
  version: "mysql-compatible:mysql",
  bind: "configured",
  port: "configured",
  persistentVolume: false,
  configuration: externalService.configuration,
  outputs: externalService.outputs,
}])
assert.deepEqual(await validateWorkspaceRecipeSemantics({
  schema: "wp-codebox/workspace-recipe/v1",
  inputs: { externalServices, services: [externalService] },
  workflow: { steps: [{ command: "wordpress.run-php", args: ["code=echo 1;"] }] },
}, "recipe.json"), [])
const exposedAdminIssues = await validateWorkspaceRecipeSemantics({
  schema: "wp-codebox/workspace-recipe/v1",
  inputs: { secretEnv: ["MYSQL_ADMIN_PASSWORD"], externalServices, services: [externalService] },
  workflow: { steps: [{ command: "wordpress.run-php", args: ["code=echo 1;"] }] },
}, "recipe.json")
assert.ok(exposedAdminIssues.some((issue) => issue.code === "runtime-service-admin-env-exposed"), "administrative credentials cannot be projected into the sandbox")
for (const inputs of [
  { runtimeEnv: { DB_PASSWORD: "shadow" } },
  { secretEnv: ["DB_PASSWORD"] },
] as const) {
  const collisionIssues = await validateWorkspaceRecipeSemantics({
    schema: "wp-codebox/workspace-recipe/v1",
    inputs: { ...inputs, externalServices, services: [externalService] },
    workflow: { steps: [{ command: "wordpress.run-php", args: ["code=echo 1;"] }] },
  }, "recipe.json")
  assert.ok(collisionIssues.some((issue) => issue.code === "runtime-service-secret-target-collision"))
}
const distributionCollisionIssues = await validateWorkspaceRecipeSemantics({
  schema: "wp-codebox/workspace-recipe/v1",
  distribution: { name: "fixture", wordpress: { root: "/wordpress" }, env: { DB_PASSWORD: "shadow" } },
  inputs: { externalServices, services: [externalService] },
  workflow: { steps: [{ command: "wordpress.run-php", args: ["code=echo 1;"] }] },
}, "recipe.json")
assert.ok(distributionCollisionIssues.some((issue) => issue.code === "runtime-service-secret-target-collision"))
const policyRecipe = { schema: "wp-codebox/workspace-recipe/v1" as const, inputs: { externalServices, services: [externalService] }, workflow: { steps: [{ command: "wordpress.phpunit", args: ["plugin-slug=example", "database-type=mysql"] }] } }
assert.ok(validateRecipeRuntimePolicy(policyRecipe, { ...policy, network: "deny" }).some((issue) => issue.code === "runtime-policy-external-service-network-denied"))
assert.ok(validateRecipeRuntimePolicy(policyRecipe, { ...policy, approvals: "never" }).some((issue) => issue.code === "runtime-policy-external-service-approval-required"))

interface FakeCall {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  stdin?: string
}

function fakeDependencies(handle?: (call: FakeCall, controller?: AbortController) => void | Promise<void>, controller?: AbortController): { dependencies: RuntimeServiceDependencies; calls: FakeCall[] } {
  const calls: FakeCall[] = []
  return {
    calls,
    dependencies: {
      environment: {
        MYSQL_ADMIN_HOST: "database.internal",
        MYSQL_ADMIN_PORT: "3307",
        MYSQL_ADMIN_USER: "provisioner",
        MYSQL_ADMIN_PASSWORD: adminPassword,
      },
      randomBytes: (size) => Buffer.alloc(size, 0xab),
      async waitForReady() {},
      async execute(command, args, options) {
        const call = { command, args, env: options.env, signal: options.signal, stdin: options.stdin }
        calls.push(call)
        await handle?.(call, controller)
        if (options.stdin?.startsWith("SELECT EXISTS")) return { stdout: "0\n0\n" }
        return { stdout: options.stdin === "SELECT 1;\n" ? "1\n" : "" }
      },
    },
  }
}

// Every preflight refusal must retain a stable, secret-free reason without connecting.
type ProvisionOptions = NonNullable<Parameters<typeof provisionRuntimeServices>[1]>
async function assertPreflightReason(
  code: string,
  message: string,
  options: ProvisionOptions = {},
  service = externalService,
  environment: Record<string, string | undefined> = {},
  details: Record<string, string> = {},
): Promise<void> {
  const fake = fakeDependencies()
  Object.assign(fake.dependencies.environment!, environment)
  await assert.rejects(provisionRuntimeServices([service], { dependencies: fake.dependencies, ...authorization, ...options }), (error: unknown) => {
    assert.ok(error instanceof RuntimeServiceProvisionError)
    const diagnostic = error.evidence[0]?.diagnostic
    assert.equal(diagnostic?.code, "provision-failed")
    assert.deepEqual(diagnostic?.reason, { code, message, ...details })
    assert.equal(error.message, `Managed runtime service failed: external-db (${code}: ${message})`)
    const serialized = JSON.stringify({ message: error.message, evidence: error.evidence })
    for (const value of Object.values(fake.dependencies.environment!)) {
      if (value) assert.equal(serialized.includes(value), false, "environment values must never enter diagnostics")
    }
    assert.equal(serialized.includes(adminPassword), false)
    return true
  })
  assert.equal(fake.calls.length, 0)
}

for (const [field, envName] of Object.entries({ hostEnv: "MYSQL_ADMIN_HOST", usernameEnv: "MYSQL_ADMIN_USER", passwordEnv: "MYSQL_ADMIN_PASSWORD", portEnv: "MYSQL_ADMIN_PORT" })) {
  await assertPreflightReason("env-unavailable", `${field} ${envName} environment variable is unavailable`, {}, externalService, { [envName]: undefined }, { field, envName })
}
for (const name of [undefined, "not-a-variable", adminPassword]) {
  await assertPreflightReason("env-unavailable", "passwordEnv must reference a runtime environment variable", {}, {
    ...externalService, configuration: { ...externalService.configuration, passwordEnv: name },
  }, {}, { field: "passwordEnv" })
}
for (const envName of ["MYSQL_ADMIN_HOST", "MYSQL_ADMIN_USER", "MYSQL_ADMIN_PORT"]) {
  const field = { MYSQL_ADMIN_HOST: "hostEnv", MYSQL_ADMIN_USER: "usernameEnv", MYSQL_ADMIN_PORT: "portEnv" }[envName]!
  await assertPreflightReason("env-unavailable", `${field} ${envName} environment variable is unavailable`, {}, externalService, { [envName]: "   " }, { field, envName })
}
for (const port of ["not-a-port", "0", "65536", "3307.5"]) {
  await assertPreflightReason("invalid-port", "External MySQL port environment value must be an integer between 1 and 65535", {}, externalService, { MYSQL_ADMIN_PORT: port })
}
for (const deniedPolicy of [undefined, { ...policy, network: "deny" as const }]) {
  await assertPreflightReason("network-policy-denied", "External MySQL access is denied by runtime network policy", { policy: deniedPolicy })
}
await assertPreflightReason("network-policy-host-not-allowed", "External MySQL host is not allowed by runtime network policy", { policy: { ...policy, network: { allowHosts: [] } } })
await assertPreflightReason("boundary-missing", "External MySQL external-service boundary is missing", { externalServices: [] })
for (const allowedHosts of [undefined, [], ["other.internal"]]) {
  await assertPreflightReason("boundary-host-not-allowlisted", "External MySQL host is not explicitly allowlisted by its external-service boundary", { externalServices: [{ ...externalServices[0]!, allowedHosts }] })
}
await assertPreflightReason("boundary-host-blocked", "External MySQL host is blocked by its external-service boundary", { externalServices: [{ ...externalServices[0]!, blockedHosts: ["database.internal"] }] })
await assertPreflightReason("boundary-writes-not-permitted", "External MySQL boundary does not permit managed writes", { externalServices: [{ ...externalServices[0]!, writes: "forbidden" }] })
await assertPreflightReason("writes-not-approved", "External MySQL managed writes were not explicitly approved", { externalServiceWritesApproved: false })
await assertPreflightReason("writes-not-approved", "External MySQL managed writes were not explicitly approved", { policy: { ...policy, approvals: "never" } })

const deniedPolicyFake = fakeDependencies()
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: deniedPolicyFake.dependencies, ...authorization, policy: { ...policy, network: "deny" } }), RuntimeServiceProvisionError)
assert.equal(deniedPolicyFake.calls.length, 0, "denied network policy fails before connecting")

const unauthorizedHostFake = fakeDependencies()
await assert.rejects(provisionRuntimeServices([externalService], {
  dependencies: unauthorizedHostFake.dependencies,
  ...authorization,
  externalServices: [{ ...externalServices[0]!, allowedHosts: ["other.internal"] }],
}), RuntimeServiceProvisionError)
assert.equal(unauthorizedHostFake.calls.length, 0, "a host absent from the external-service allowlist fails before connecting")

const approvalRefusalFake = fakeDependencies()
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: approvalRefusalFake.dependencies, ...authorization, externalServiceWritesApproved: false }), RuntimeServiceProvisionError)
assert.equal(approvalRefusalFake.calls.length, 0, "write approval refusal fails before connecting")

const ambiguousTargetsFake = fakeDependencies()
const secondExternalService: WorkspaceRecipeRuntimeService = { ...externalService, id: "external-db-two", outputs: { password: "SECOND_MYSQL_PASSWORD" } }
await assert.rejects(provisionRuntimeServices([externalService, secondExternalService], { dependencies: ambiguousTargetsFake.dependencies, ...authorization }), RuntimeServiceProvisionError)
assert.equal(ambiguousTargetsFake.calls.length, 0, "multiple connector targets fail before provisioning")
const multipleConnectorIssues = await validateWorkspaceRecipeSemantics({
  schema: "wp-codebox/workspace-recipe/v1",
  inputs: { externalServices, services: [externalService, secondExternalService] },
  workflow: { steps: [{ command: "wordpress.run-php", args: ["code=echo 1;"] }] },
}, "recipe.json")
assert.ok(multipleConnectorIssues.some((issue) => issue.code === "ambiguous-runtime-service-secret-target"))

const collidingTargetFake = fakeDependencies()
const collidingTargetService: WorkspaceRecipeRuntimeService = { ...externalService, outputs: { host: "DB_PASSWORD", password: "MYSQL_PASSWORD" } }
await assert.rejects(provisionRuntimeServices([collidingTargetService], { dependencies: collidingTargetFake.dependencies, ...authorization }), RuntimeServiceProvisionError)
assert.equal(collidingTargetFake.calls.length, 0, "managed output target collisions fail before provisioning")

const reservedTargetFake = fakeDependencies()
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: reservedTargetFake.dependencies, ...authorization, reservedEnvNames: ["DB_PASSWORD"] }), RuntimeServiceProvisionError)
assert.equal(reservedTargetFake.calls.length, 0, "injected target shadows fail before provisioning")

const lateCollisionService: WorkspaceRecipeRuntimeService = structuredClone(externalService)
const lateCollisionFake = fakeDependencies((call) => {
  if (call.stdin?.startsWith("SELECT EXISTS")) lateCollisionService.outputs.host = "DB_PASSWORD"
})
await assert.rejects(provisionRuntimeServices([lateCollisionService], { dependencies: lateCollisionFake.dependencies, ...authorization }), RuntimeServiceProvisionError)
assert.equal(lateCollisionFake.calls.some((call) => call.stdin?.startsWith("DROP DATABASE")), true, "post-allocation target collisions roll back provisioned resources")

const successFake = fakeDependencies()
const provisioned = await provisionRuntimeServices([externalService], { dependencies: successFake.dependencies, ...authorization })
assert.equal(provisioned.env.DB_HOST, "database.internal")
assert.equal(provisioned.env.DB_PORT, "3307")
assert.match(provisioned.env.DB_NAME ?? "", /^wp_codebox_[a-f0-9]{24}$/)
assert.match(provisioned.env.DB_USER ?? "", /^wpcb_[a-f0-9]{24}$/)
const generatedPassword = provisioned.secretEnv.MYSQL_PASSWORD ?? ""
assert.match(generatedPassword, /^[A-Za-z0-9_-]+$/)
assert.equal(provisioned.env.DB_PASSWORD, undefined, "password is absent from the non-secret output channel")
assert.deepEqual(provisioned.secretEnvTargets, { DB_PASSWORD: "MYSQL_PASSWORD" })
assert.equal(provisioned.evidence[0]?.provider, "external")
assert.equal(provisioned.evidence[0]?.readiness, "ready")
const createDatabase = successFake.calls.find((call) => call.stdin?.startsWith("CREATE DATABASE"))
const createUser = successFake.calls.find((call) => call.stdin?.startsWith("CREATE USER"))
assert.match(createDatabase?.stdin ?? "", /^CREATE DATABASE `wp_codebox_[a-f0-9]{24}`;\n$/)
assert.match(createUser?.stdin ?? "", /^CREATE USER 'wpcb_[a-f0-9]{24}'@'%' IDENTIFIED BY '[A-Za-z0-9_-]+';\n$/)
assert.equal(successFake.calls.some((call) => call.args.some((arg) => arg.includes(adminPassword) || arg.includes(generatedPassword))), false, "passwords never enter argv")
assert.equal(JSON.stringify(runtimeServicePlan([externalService])).includes(adminPassword), false)
assert.equal(JSON.stringify(provisioned.evidence).includes(adminPassword), false)
assert.equal(JSON.stringify(provisioned.evidence).includes(generatedPassword), false)
const bootstrapRoot = await mkdtemp(join(tmpdir(), "wp-codebox-external-mysql-bootstrap-"))
const wordpressRoot = await mkdtemp(join(tmpdir(), "wp-codebox-external-mysql-wordpress-"))
try {
  const bootstrapCalls: Parameters<PlaygroundCliModule["runCLI"]>[0][] = []
  const bootstrapRuns: Array<({ code: string } | { scriptPath: string }) & { env?: Record<string, string> }> = []
  const cliModule: PlaygroundCliModule = { async runCLI(options) {
    bootstrapCalls.push(options)
    return { serverUrl: "http://127.0.0.1:65535", playground: { async run(runOptions) { bootstrapRuns.push(runOptions); return { text: runOptions.env?.DB_PASSWORD ?? "" } } }, async [Symbol.asyncDispose]() {} }
  } }
  const secondaryConnectorSecret = "secondary-connector-secret"
  const runtimeSpec: RuntimeCreateSpec = {
    backend: "wordpress-playground",
    environment: { version: "mounted", wordpressInstallMode: "do-not-attempt-installing", databaseSetup: "external", assets: { wordpressDirectory: wordpressRoot }, blueprint: {} },
    policy,
    runtimeEnv: provisioned.env,
    secretEnv: { ...provisioned.secretEnv, CACHE_PASSWORD: secondaryConnectorSecret },
    secretEnvTargets: { ...provisioned.secretEnvTargets, CACHE_AUTH: "CACHE_PASSWORD" },
    artifactsDirectory: bootstrapRoot,
  }
  assert.throws(() => bootstrapPhpCode({ ...runtimeSpec, runtimeEnv: { ...runtimeSpec.runtimeEnv, DB_PASSWORD: "shadow" } }, "echo 1;", []), /collides with injected environment/)
  assert.throws(() => bootstrapPhpCode(runtimeSpec, "echo 1;", [`runtime-env-json=${JSON.stringify({ DB_PASSWORD: "shadow" })}`]), /collides with injected environment/)
  const generatedCommandPhp = bootstrapPhpCode(runtimeSpec, "echo getenv('DB_PASSWORD');", [])
  const generatedAbilityPhp = bootstrapAbilityPhpCode(runtimeSpec, "echo getenv('DB_PASSWORD');")
  assert.equal(generatedCommandPhp.includes(generatedPassword), false, "connector password is absent from generated command PHP")
  assert.equal(generatedCommandPhp.includes(secondaryConnectorSecret), false, "all mapped connector secrets are absent from generated command PHP")
  assert.equal(generatedAbilityPhp.includes(generatedPassword), false, "connector password is absent from generated ability PHP")
  assert.equal(generatedAbilityPhp.includes(secondaryConnectorSecret), false, "all mapped connector secrets are absent from generated ability PHP")
  const server = await startPlaygroundCliServer(runtimeSpec, [], { cliModule })
  const connectorResponse = await server.playground.run({ code: "<?php echo getenv('DB_PASSWORD');" })
  await server.playground.run({ code: generatedCommandPhp })
  await server.playground.run({ code: generatedAbilityPhp })
  assert.equal(connectorResponse.text, generatedPassword, "generated password reaches PHP through the ephemeral run environment")
  assert.equal(bootstrapRuns[0]?.env?.DB_PASSWORD, generatedPassword, "direct runs receive connector secrets through PHP.run env")
  assert.equal(bootstrapRuns.every((run) => !("code" in run) || !run.code.includes(generatedPassword)), true, "captured PHP source never contains the connector password")
  assert.equal(bootstrapCalls[0]?.phpEnv?.DB_PASSWORD, generatedPassword, "Playground startup receives the generated password through its in-memory PHP environment")
  assert.equal(bootstrapCalls[0]?.phpEnv?.CACHE_AUTH, secondaryConnectorSecret, "multiple connector targets resolve through the same in-memory channel")
  await server[Symbol.asyncDispose]()
  const mounts = bootstrapCalls[0]?.["mount-before-install"] ?? []
  const autoPrependPath = mounts.find((mount) => mount.vfsPath === "/internal/shared/wp-codebox-auto-prepend.php")?.hostPath
  const wpConfigPath = mounts.find((mount) => mount.vfsPath === "/wordpress/wp-config.php")?.hostPath
  assert.ok(autoPrependPath && wpConfigPath)
  const autoPrepend = await readFile(autoPrependPath, "utf8")
  const wpConfig = await readFile(wpConfigPath, "utf8")
  assert.match(wpConfig, /getenv\('DB_PASSWORD'\)/)
  assert.equal(autoPrepend.includes(generatedPassword), false, "generated password is not serialized into auto-prepend PHP")
  assert.equal(wpConfig.includes(generatedPassword), false, "generated password is not serialized into wp-config")
  assert.equal(await directoryContains(bootstrapRoot, generatedPassword), false, "generated password is absent from persisted artifact files")
  assert.equal(await directoryContains(bootstrapRoot, secondaryConnectorSecret), false, "secondary connector secret is absent from persisted artifact files")
  assert.equal(await directoryContains(wordpressRoot, generatedPassword), false, "generated password is absent from persisted WordPress files")
} finally {
  await rm(bootstrapRoot, { recursive: true, force: true })
  await rm(wordpressRoot, { recursive: true, force: true })
}
await provisioned.release()
await provisioned.release()
assert.equal(successFake.calls.filter((call) => call.stdin?.startsWith("DROP DATABASE")).length, 1)
assert.equal(successFake.calls.filter((call) => call.stdin?.startsWith("DROP USER")).length, 1)
assert.equal(successFake.calls.filter((call) => call.stdin === "SELECT 1;\n").length, 1, "the isolated account is authenticated before workload execution")
assert.equal(provisioned.evidence[0]?.teardown, "completed")

const insufficientFake = fakeDependencies((call) => {
  if (call.stdin?.startsWith("CREATE DATABASE")) throw new Error(`permission denied ${adminPassword}`)
})
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: insufficientFake.dependencies, ...authorization }), (error: unknown) => {
  assert.ok(error instanceof RuntimeServiceProvisionError)
  assert.equal(error.message.includes(adminPassword), false)
  assert.equal(JSON.stringify(error.evidence).includes(adminPassword), false)
  assert.equal(error.evidence[0]?.readiness, "failed")
  return true
})
assert.equal(insufficientFake.calls.some((call) => call.stdin === "SELECT 1;\n"), false, "insufficient privileges fail before workload credentials are used")
assert.equal(insufficientFake.calls.some((call) => call.stdin?.startsWith("DROP DATABASE")), true, "an uncertain partial create is rolled back")

const partialFake = fakeDependencies((call) => {
  if (call.stdin?.startsWith("CREATE USER")) throw new Error("create user denied")
})
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: partialFake.dependencies, ...authorization }), RuntimeServiceProvisionError)
assert.equal(partialFake.calls.some((call) => call.stdin?.startsWith("DROP DATABASE")), true)
assert.equal(partialFake.calls.some((call) => call.stdin?.startsWith("DROP USER")), true, "partial user creation is treated as uncertain and rolled back")

const cancellation = new AbortController()
const cancelledFake = fakeDependencies((call, controller) => {
  if (call.stdin?.startsWith("CREATE DATABASE")) controller?.abort()
}, cancellation)
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: cancelledFake.dependencies, signal: cancellation.signal, ...authorization }), (error: unknown) => {
  assert.ok(error instanceof RuntimeServiceProvisionError)
  assert.equal(error.evidence[0]?.diagnostic?.code, "interrupted")
  assert.equal(error.evidence[0]?.teardown, "completed")
  return true
})
const cancelledCleanup = cancelledFake.calls.find((call) => call.stdin?.startsWith("DROP DATABASE"))
assert.equal(cancelledCleanup?.signal, undefined, "cleanup uses an independent context after cancellation")

const cleanupFailureFake = fakeDependencies((call) => {
  if (call.stdin?.startsWith("DROP DATABASE")) throw new Error(`cleanup leaked ${adminPassword}`)
})
const cleanupFailure = await provisionRuntimeServices([externalService], { dependencies: cleanupFailureFake.dependencies, ...authorization })
await assert.rejects(cleanupFailure.release(), (error: unknown) => {
  assert.ok(error instanceof Error)
  assert.equal(error.message.includes(adminPassword), false)
  return true
})
assert.equal(cleanupFailureFake.calls.some((call) => call.stdin?.startsWith("DROP USER")), true, "user cleanup continues after database cleanup fails")
assert.equal(cleanupFailure.evidence[0]?.teardown, "failed")
assert.equal(cleanupFailure.evidence[0]?.diagnostic?.code, "teardown-failed")

const unavailableNamespaceFake = fakeDependencies((call) => {
  if (call.stdin?.startsWith("SELECT EXISTS")) return undefined
})
unavailableNamespaceFake.dependencies.execute = async (command, args, options) => {
  unavailableNamespaceFake.calls.push({ command, args, env: options.env, signal: options.signal, stdin: options.stdin })
  return { stdout: options.stdin?.startsWith("SELECT EXISTS") ? "1\n0\n" : "" }
}
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: unavailableNamespaceFake.dependencies, ...authorization }), RuntimeServiceProvisionError)
assert.equal(unavailableNamespaceFake.calls.some((call) => call.stdin?.startsWith("CREATE")), false, "a namespace that cannot be proven unused fails closed")

const missingCredentials = fakeDependencies()
missingCredentials.dependencies.environment = {}
await assert.rejects(provisionRuntimeServices([externalService], { dependencies: missingCredentials.dependencies, ...authorization }), (error: unknown) => error instanceof RuntimeServiceProvisionError && error.evidence[0]?.diagnostic?.code === "provision-failed")
assert.equal(missingCredentials.calls.length, 0, "missing host credential references fail before invoking a database client")

const mariaService: WorkspaceRecipeRuntimeService = { ...externalService, configuration: { ...externalService.configuration, engine: "mariadb" } }
const mariaFake = fakeDependencies()
const maria = await provisionRuntimeServices([mariaService], { dependencies: mariaFake.dependencies, ...authorization })
assert.equal(runtimeServicePlan([mariaService])[0]?.version, "mysql-compatible:mariadb")
assert.equal(mariaFake.calls.every((call) => call.command === "mariadb"), true)
await maria.release()

await assert.rejects(executeRuntimeServiceProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(4096))"], { timeout: 10_000, maxOutputBytes: 128 }), (error: unknown) => {
  const bounded = error as Error & { code?: string; stdout?: string; stderr?: string }
  assert.equal(bounded.code, "runtime-service-output-overflow")
  assert.ok(Buffer.byteLength(bounded.stdout ?? "") <= 128)
  assert.ok(Buffer.byteLength(bounded.stderr ?? "") <= 128)
  return true
})

console.log("external MySQL runtime service tests passed")

async function directoryContains(root: string, needle: string): Promise<boolean> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      if (await directoryContains(path, needle)) return true
    } else if (entry.isFile() && (await readFile(path)).includes(Buffer.from(needle))) {
      return true
    }
  }
  return false
}
