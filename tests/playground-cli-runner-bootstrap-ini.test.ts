import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { shouldUseProgrammaticPlaygroundRunner, startPlaygroundCliServer, type PlaygroundCliModule } from "../packages/runtime-playground/src/playground-cli-runner.js"
import type { RuntimeCreateSpec } from "../packages/runtime-core/src/index.js"

const wordpressDevelopDirectory = await mkdtemp(join(tmpdir(), "wp-codebox-wordpress-develop-"))
const artifactsDirectory = await mkdtemp(join(tmpdir(), "wp-codebox-artifacts-"))
const calls: Parameters<PlaygroundCliModule["runCLI"]>[0][] = []
const runs: Array<({ code: string } | { scriptPath: string }) & { env?: Record<string, string> }> = []

const cliModule: PlaygroundCliModule = {
  async runCLI(options) {
    calls.push(options)
    return {
      serverUrl: "http://127.0.0.1:65535",
      playground: {
        async run(runOptions) {
          runs.push(runOptions)
          return { text: runOptions.env?.DB_PASSWORD ?? "" }
        },
      },
      async [Symbol.asyncDispose]() {},
    }
  },
}

try {
  const spec: RuntimeCreateSpec = {
    backend: "wordpress-playground",
    environment: {
      version: "mounted-wordpress-source",
      phpVersion: "8.4",
      workers: 6,
      wordpressInstallMode: "do-not-attempt-installing",
      databaseSetup: "external",
      assets: { wordpressDirectory: wordpressDevelopDirectory },
      extensions: [{ manifest: "/tmp/sodium/manifest.json" }],
      bundledExtensions: ["intl", "redis"],
      blueprint: {},
    },
    policy: {
      network: "deny",
      filesystem: "readwrite-mounts",
      commands: ["wordpress.run-php"],
      secrets: "none",
      approvals: "never",
    },
    metadata: {
      recipe: {
        inputs: {
          pluginRuntime: {
            php: {
              iniEntries: { memory_limit: "512M" },
              bootstrapIniEntries: { "opcache.enable_cli": "1", "opcache.file_cache": "/tmp/opcache" },
            },
          },
        },
      },
    },
    runtimeEnv: { TC_MYSQL_PORT: "33060", DB_HOST: "127.0.0.1", DB_PORT: "33061", DB_USER: "runtime", DB_NAME: "runtime" },
    secretEnv: { DB_PASSWORD: "secret" },
    secretEnvTargets: { DB_PASSWORD: "DB_PASSWORD" },
    artifactsDirectory,
  }

  await assert.rejects(startPlaygroundCliServer({
    ...spec,
    metadata: { recipe: { distribution: { name: "shadow", wordpress: { root: "/wordpress" }, env: { DB_PASSWORD: "shadow" } } } },
  }, [], { cliModule }), /collides with injected environment/)
  assert.equal(calls.length, 0, "distribution target shadows fail before Playground startup")

  const server = await startPlaygroundCliServer(spec, [], { cliModule })
  assert.equal((await server.playground.run({ code: "<?php echo getenv('DB_PASSWORD');" })).text, "secret")
  await server[Symbol.asyncDispose]()

  assert.equal(calls.length, 1)
  assert.equal(calls[0]["mount-before-install"]?.length, 6)
  assert.equal(calls[0]["mount-before-install"]?.[0]?.vfsPath, "/internal/shared/php.ini")
  assert.equal(calls[0]["mount-before-install"]?.[1]?.vfsPath, "/internal/shared/wp-codebox-auto-prepend.php")
  assert.equal(calls[0]["mount-before-install"]?.[2]?.vfsPath, "/internal/wp-codebox")
  assert.match(calls[0]["mount-before-install"]?.[3]?.vfsPath ?? "", /^\/wordpress\/wp-codebox-execute-[a-f0-9]{24}\.php$/)
  // A wordpress-develop checkout is the runtime root, not an ordinary post-startup mount.
  assert.equal(calls[0]["mount-before-install"]?.[4]?.vfsPath, "/wordpress/wp-config.php")
  assert.deepEqual(calls[0]["mount-before-install"]?.[5], { hostPath: wordpressDevelopDirectory, vfsPath: "/wordpress" })
  assert.deepEqual(calls[0].mount, [])
  assert.equal(calls[0].workers, 6)
  assert.equal("internalCookieStore" in calls[0], false, "browser cookies must remain outside the CLI-global cookie store")
  assert.equal(calls[0].wordpressInstallMode, "do-not-attempt-installing")
  assert.equal(calls[0].skipSqliteSetup, true)
  assert.deepEqual(calls[0].phpEnv, {
    TC_MYSQL_PORT: "33060",
    DB_HOST: "127.0.0.1",
    DB_PORT: "33061",
    DB_USER: "runtime",
    DB_NAME: "runtime",
    DB_PASSWORD: "secret",
  })
  assert.equal(shouldUseProgrammaticPlaygroundRunner(spec), false)
  assert.deepEqual(calls[0].phpIniEntries, { memory_limit: "512M" })
  assert.deepEqual(calls[0].phpExtension, ["/tmp/sodium/manifest.json"])
  assert.equal(calls[0].intl, true)
  assert.equal(calls[0].redis, true)
  assert.equal(calls[0].memcached, undefined)
  const sharedPhpIniPath = calls[0]["mount-before-install"]?.[0]?.hostPath
  const sharedAutoPrependPath = calls[0]["mount-before-install"]?.[1]?.hostPath
  assert.equal(typeof sharedPhpIniPath, "string")
  assert.equal(typeof sharedAutoPrependPath, "string")
  const sharedPhpIni = await readFile(sharedPhpIniPath as string, "utf8")
  assert.match(sharedPhpIni, /opcache\.file_cache = \/tmp\/opcache/)
  assert.deepEqual(sharedPhpIni.match(/^opcache\.enable_cli = .*$/gm), ["opcache.enable_cli = 1"], "recipe override is the only serialized value")
  assert.match(sharedPhpIni, /^opcache\.enable = 0$/m)
  // The runtime default memory ceiling stays high enough for collect_artifacts to
  // base64 heavy snapshot/declared-artifact files without a hard PHP fatal.
  assert.match(sharedPhpIni, /memory_limit=512M/)
  assert.match(sharedPhpIni, /auto_prepend_file=\/internal\/shared\/wp-codebox-auto-prepend\.php/)
  const sharedAutoPrepend = await readFile(sharedAutoPrependPath as string, "utf8")
  assert.match(sharedAutoPrepend, /require_once '\/internal\/shared\/auto_prepend_file\.php'/)
  assert.match(sharedAutoPrepend, /putenv\("TC_MYSQL_PORT=33060"\);/)
  assert.match(sharedAutoPrepend, /getenv\('DB_USER'\) \?: 'root'/)
  assert.match(sharedAutoPrepend, /getenv\('DB_NAME'\) \?: 'runtime'/)
  assert.doesNotMatch(sharedAutoPrepend, /secret/)
  assert.equal(runs[0]?.env?.DB_PASSWORD, "secret")
  assert.deepEqual(runs[0]?.env, calls[0].phpEnv)
  const requestWorkerPath = calls[0]["mount-before-install"]?.[3]?.hostPath
  assert.equal(typeof requestWorkerPath, "string")
  assert.doesNotMatch(await readFile(requestWorkerPath as string, "utf8"), /secret/)
  const externalWpConfigPath = calls[0]["mount-before-install"]?.[4]?.hostPath
  assert.equal(typeof externalWpConfigPath, "string")
  const externalWpConfig = await readFile(externalWpConfigPath as string, "utf8")
  assert.match(externalWpConfig, /define\('DB_HOST', "127\.0\.0\.1:33061"\)/)
  assert.match(externalWpConfig, /define\('DB_PASSWORD', \(string\) getenv\('DB_PASSWORD'\)\)/)
  assert.doesNotMatch(externalWpConfig, /secret/)

  calls.length = 0
  const passwordlessExternalServer = await startPlaygroundCliServer({ ...spec, secretEnv: {}, secretEnvTargets: {} }, [], { cliModule })
  assert.equal((await passwordlessExternalServer.playground.run({ code: "<?php echo getenv('DB_PASSWORD');" })).text, "", "connector secrets do not leak across runtime instances")
  await passwordlessExternalServer[Symbol.asyncDispose]()
  assert.deepEqual(calls[0]?.phpEnv, {
    TC_MYSQL_PORT: "33060",
    DB_HOST: "127.0.0.1",
    DB_PORT: "33061",
    DB_USER: "runtime",
    DB_NAME: "runtime",
  })
  assert.equal(calls[0]?.["mount-before-install"]?.some((mount) => mount.vfsPath === "/internal/wp-codebox"), true, "passwordless external databases retain isolated request workers")
  assert.equal(calls[0]?.["mount-before-install"]?.some((mount) => /^\/wordpress\/wp-codebox-execute-[a-f0-9]{24}\.php$/.test(mount.vfsPath)), true)

  calls.length = 0
  const customDatabaseServer = await startPlaygroundCliServer({
    ...spec,
    runtimeEnv: { TC_MYSQL_PORT: "33060" },
    secretEnv: { DB_PASSWORD: "secret" },
    secretEnvTargets: { DB_PASSWORD: "DB_PASSWORD" },
  }, [], { cliModule })
  await customDatabaseServer[Symbol.asyncDispose]()
  const customDatabaseAutoPrependPath = calls[0]?.["mount-before-install"]?.[1]?.hostPath
  assert.equal(typeof customDatabaseAutoPrependPath, "string")
  assert.doesNotMatch(await readFile(customDatabaseAutoPrependPath as string, "utf8"), /WP_CODEBOX_MANAGED_DB_DIAGNOSTIC/, "custom database mappings bypass the canonical endpoint diagnostic")

  calls.length = 0
  const defaultRuntimeIniSpec: RuntimeCreateSpec = {
    ...spec,
    environment: { ...spec.environment, databaseSetup: undefined },
    metadata: {},
  }

  const defaultRuntimeIniServer = await startPlaygroundCliServer(defaultRuntimeIniSpec, [], { cliModule })
  await defaultRuntimeIniServer[Symbol.asyncDispose]()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].workers, 6)
  assert.deepEqual(calls[0].phpIniEntries, { memory_limit: "512M" })
  assert.equal(calls[0].skipSqliteSetup, false)
  assert.equal(shouldUseProgrammaticPlaygroundRunner(defaultRuntimeIniSpec), true)

  calls.length = 0
  const customDropInServer = await startPlaygroundCliServer({
    ...defaultRuntimeIniSpec,
    environment: {
      ...defaultRuntimeIniSpec.environment,
      databaseSetup: "custom-drop-in",
      blueprint: { steps: [{ step: "defineWpConfigConsts", consts: { MARKDOWN_DB_BACKEND: "mdi-native", WP_DEBUG: true, RETRY_LIMIT: 3 } }] },
    },
  }, [
    { type: "directory", source: wordpressDevelopDirectory, target: "/wordpress/wp-content/custom-db", mode: "readonly", phase: "pre-install" },
    { type: "directory", source: wordpressDevelopDirectory, target: "/wordpress/wp-content/post-install", mode: "readonly" },
  ], { cliModule })
  await customDropInServer[Symbol.asyncDispose]()
  assert.equal(calls[0]?.skipSqliteSetup, true)
  assert.equal(calls[0]?.phpEnv, undefined, "custom drop-ins do not inherit external database bindings")
  const customDropInWpConfigPath = calls[0]?.["mount-before-install"]?.find((mount) => mount.vfsPath === "/wordpress/wp-config.php")?.hostPath
  assert.equal(typeof customDropInWpConfigPath, "string")
  assert.match(await readFile(customDropInWpConfigPath as string, "utf8"), /define\('DB_NAME', 'custom_drop_in'\)/)
  assert.equal(calls[0]?.["mount-before-install"]?.some((mount) => mount.vfsPath === "/wordpress/wp-content/custom-db"), true)
  assert.equal(calls[0]?.mount?.some((mount) => mount.vfsPath === "/wordpress/wp-content/post-install"), true)
  assert.deepEqual(calls[0]?.define, { MARKDOWN_DB_BACKEND: "mdi-native" })
  assert.deepEqual(calls[0]?.["define-bool"], { WP_DEBUG: true })
  assert.deepEqual(calls[0]?.["define-number"], { RETRY_LIMIT: 3 })
  assert.equal(shouldUseProgrammaticPlaygroundRunner({
    ...defaultRuntimeIniSpec,
    environment: { ...defaultRuntimeIniSpec.environment, databaseSetup: "custom-drop-in" },
  }), false)

  calls.length = 0
  const downloadedWordPressSpec: RuntimeCreateSpec = {
    ...defaultRuntimeIniSpec,
    environment: {
      ...defaultRuntimeIniSpec.environment,
      version: "latest",
      wordpressInstallMode: undefined,
      workers: undefined,
      assets: undefined,
    },
  }

  const downloadedWordPressServer = await startPlaygroundCliServer(downloadedWordPressSpec, [], { cliModule })
  await downloadedWordPressServer[Symbol.asyncDispose]()

  assert.equal(calls.length, 1)
  assert.equal(calls[0]["mount-before-install"]?.length, 4)
  assert.equal(calls[0]["mount-before-install"]?.[0]?.vfsPath, "/internal/shared/php.ini")
  assert.equal(calls[0]["mount-before-install"]?.[1]?.vfsPath, "/internal/shared/wp-codebox-auto-prepend.php")
  assert.equal(calls[0]["mount-before-install"]?.[2]?.vfsPath, "/internal/wp-codebox")
  assert.match(calls[0]["mount-before-install"]?.[3]?.vfsPath ?? "", /^\/wordpress\/wp-codebox-execute-[a-f0-9]{24}\.php$/)
  assert.equal(calls[0].wordpressInstallMode, undefined)
  assert.equal(calls[0].workers, 1)
  assert.equal(shouldUseProgrammaticPlaygroundRunner(downloadedWordPressSpec), false)

  // No pluginRuntime, extensions, or auto-prepend body: defaults must still be
  // mounted without causing a mounted WordPress source to select the programmatic runner.
  calls.length = 0
  const plainSpec: RuntimeCreateSpec = {
    ...defaultRuntimeIniSpec,
    environment: { ...defaultRuntimeIniSpec.environment, extensions: undefined },
    runtimeEnv: undefined,
    secretEnv: undefined,
    secretEnvTargets: undefined,
  }
  assert.equal(shouldUseProgrammaticPlaygroundRunner(plainSpec), false)
  assert.equal(shouldUseProgrammaticPlaygroundRunner({
    ...plainSpec,
    metadata: spec.metadata,
  }), true, "explicit bootstrap entries still select the programmatic runner")
  const plainServer = await startPlaygroundCliServer(plainSpec, [], { cliModule })
  await plainServer[Symbol.asyncDispose]()
  const plainIniMount = calls[0]["mount-before-install"]?.find((mount) => mount.vfsPath === "/internal/shared/php.ini")
  assert.ok(plainIniMount, "default php.ini is mounted before install")
  const plainIni = await readFile(plainIniMount.hostPath, "utf8")
  assert.match(plainIni, /^opcache\.enable = 0$/m)
  assert.match(plainIni, /^opcache\.enable_cli = 0$/m)
  const plainAutoPrependMount = calls[0]["mount-before-install"]?.find((mount) => mount.vfsPath === "/internal/shared/wp-codebox-auto-prepend.php")
  assert.ok(plainAutoPrependMount)
  assert.match(await readFile(plainAutoPrependMount.hostPath, "utf8"), /require_once '\/internal\/shared\/auto_prepend_file\.php'/)

  calls.length = 0
  const unmanagedInstallServer = await startPlaygroundCliServer({
    ...downloadedWordPressSpec,
    environment: { ...downloadedWordPressSpec.environment, databaseSetup: "custom-drop-in" },
  }, [], { cliModule })
  await unmanagedInstallServer[Symbol.asyncDispose]()
  assert.equal(calls[0]?.wordpressInstallMode, "do-not-attempt-installing")

  calls.length = 0
  const distributionOnlySpec: RuntimeCreateSpec = {
    ...spec,
    metadata: {
      recipe: {
        distribution: {
          name: "branch-preview",
          wordpress: { root: "/wordpress" },
          env: { WPCOM_BRANCH: "feature/example", FEATURE_ENABLED: true, EMPTY_VALUE: null },
          constants: { WPCOM_IS_BRANCH_PREVIEW: true, WPCOM_BRANCH_ID: 123 },
        },
      },
    },
  }

  const distributionOnlyServer = await startPlaygroundCliServer(distributionOnlySpec, [], { cliModule })
  await distributionOnlyServer[Symbol.asyncDispose]()

  assert.equal(calls.length, 1)
  const distributionAutoPrependPath = calls[0]["mount-before-install"]?.[1]?.hostPath
  assert.equal(typeof distributionAutoPrependPath, "string")
  const distributionAutoPrepend = await readFile(distributionAutoPrependPath as string, "utf8")
  assert.match(distributionAutoPrepend, /putenv\("WPCOM_BRANCH=feature\/example"\);/)
  assert.match(distributionAutoPrepend, /putenv\("FEATURE_ENABLED=true"\);/)
  assert.match(distributionAutoPrepend, /putenv\("EMPTY_VALUE="\);/)
  assert.match(distributionAutoPrepend, /define\("WPCOM_IS_BRANCH_PREVIEW", true\)/)
  assert.match(distributionAutoPrepend, /define\("WPCOM_BRANCH_ID", 123\)/)
} finally {
  await rm(wordpressDevelopDirectory, { recursive: true, force: true })
  await rm(artifactsDirectory, { recursive: true, force: true })
}

console.log("playground cli runner bootstrap ini ok")
