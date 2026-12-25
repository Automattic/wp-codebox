import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join } from "node:path"

import * as esmBlueprints from "@wp-playground/blueprints"
import { MAX_SOURCE_DOWNLOAD_ATTEMPTS, SOURCE_RETRY_DELAY_MS_ENV } from "../packages/cli/src/source-policy.js"
import type { RuntimeCreateSpec } from "../packages/runtime-core/src/index.js"
import { startPlaygroundCliServer, type PlaygroundCliModule } from "../packages/runtime-playground/src/playground-cli-runner.js"
import { BUNDLED_WP_CLI_PHAR_PATH, loadWpCliPhar, WP_CLI_PHAR, WP_CLI_PHAR_URL, WP_CLI_PHAR_URL_ENV } from "../packages/runtime-playground/src/wp-cli-phar-source.js"
import { withTempDir } from "../scripts/test-kit.js"

const cjsBlueprints = createRequire(import.meta.url)("@wp-playground/blueprints") as typeof esmBlueprints
const OVERRIDE_URL = "https://mirror.example.test/custom-wp-cli.phar"
const PHAR_HOST = new URL(WP_CLI_PHAR_URL).hostname

const environmentNames = [SOURCE_RETRY_DELAY_MS_ENV, WP_CLI_PHAR_URL_ENV]
const originalEnvironment = new Map(environmentNames.map((name) => [name, process.env[name]]))
const originalFetch = globalThis.fetch
const originalWarn = console.warn

type Step = () => Response
let requests: string[] = []
let warnings: string[] = []

/** Serve the steps in order, repeating the last one. */
function stubFetch(...steps: Step[]): void {
  requests = []
  globalThis.fetch = async (input) => {
    requests.push(String(input))
    return steps[Math.min(requests.length, steps.length) - 1]()
  }
}

const reply = (status: number, body: BodyInit = "body"): Step => () => new Response(body, { status })
const refuse: Step = () => { throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }) }
const sha256 = (contents: Uint8Array): string => createHash("sha256").update(contents).digest("hex")

try {
  await withTempDir("wp-codebox-wp-cli-phar-", async (directory) => {
    const phar = await readFile(BUNDLED_WP_CLI_PHAR_PATH)
    const missing = join(directory, "missing.phar")
    const wordpressDirectory = join(directory, "wordpress")
    await mkdir(wordpressDirectory)

    /** Boot through the real runner and blueprint compiler; only PHP itself is faked. */
    const boot = async (blueprints: typeof esmBlueprints): Promise<Map<string, Uint8Array>> => {
      const files = new Map<string, Uint8Array>()
      const cliModule: PlaygroundCliModule = {
        async runCLI({ blueprint }) {
          const compiled = await blueprints.compileBlueprint(blueprint as never)
          await compiled.run({ writeFile: async (path: string, contents: Uint8Array) => { files.set(path, contents) } } as never)
          return { serverUrl: "http://127.0.0.1:65535", playground: { run: async () => ({ text: "" }) }, async [Symbol.asyncDispose]() {} }
        },
      }
      const spec: RuntimeCreateSpec = {
        backend: "wordpress-playground",
        environment: { version: "mounted-wordpress-source", assets: { wordpressDirectory }, blueprint: { steps: [] } },
        policy: { network: "deny", filesystem: "readwrite-mounts", commands: ["wordpress.wp-cli"], secrets: "none", approvals: "never" },
        artifactsDirectory: join(directory, "artifacts"),
      }
      const server = await startPlaygroundCliServer(spec, [], { cliModule })
      await server[Symbol.asyncDispose]()
      return files
    }

    const tests: Record<string, () => Promise<void>> = {
      async "bundles the pinned phar, and both patched Playground builds use the same URL"() {
        assert.equal(sha256(phar), WP_CLI_PHAR.sha256)
        const patch = await readFile(new URL("../patches/@wp-playground+blueprints+3.1.46.patch", import.meta.url), "utf8")
        const urls = patch.split("\n").filter((line) => line.startsWith("+")).join("\n").match(/https:\/\/[^"\s]+\/wp-cli\.phar/g)
        assert.deepEqual(urls, [WP_CLI_PHAR_URL, WP_CLI_PHAR_URL])
      },
      async "boots from the bundled phar while the phar host is unreachable"() {
        for (const blueprints of [esmBlueprints, cjsBlueprints]) {
          stubFetch(refuse)
          const files = await boot(blueprints)
          assert.equal(sha256(files.get("/tmp/wp-cli.phar")!), WP_CLI_PHAR.sha256)
          assert.deepEqual(requests, [])
        }
      },
      async "recovers from transient failures when the bundled phar is missing"() {
        stubFetch(refuse, reply(503), reply(200, phar))
        assert.equal(sha256(await loadWpCliPhar(missing)), WP_CLI_PHAR.sha256)
        assert.deepEqual(requests, [WP_CLI_PHAR_URL, WP_CLI_PHAR_URL, WP_CLI_PHAR_URL])
        assert.match(warnings.join("\n"), /wp-cli-phar-bundle-unusable: .*ENOENT/)
      },
      async "rejects sha256 mismatches in the bundled and downloaded phar"() {
        const corrupt = join(directory, "corrupt.phar")
        await writeFile(corrupt, "corrupt")
        stubFetch(reply(200, phar))
        assert.equal(sha256(await loadWpCliPhar(corrupt)), WP_CLI_PHAR.sha256)
        assert.match(warnings.join("\n"), /sha256 mismatch/)

        stubFetch(reply(200, "tampered"))
        await assert.rejects(loadWpCliPhar(corrupt), {
          message: `wp-cli.phar sha256 mismatch for ${WP_CLI_PHAR_URL}: expected ${WP_CLI_PHAR.sha256}, got ${sha256(Buffer.from("tampered"))}`,
        })
        assert.equal(requests.length, 1)
      },
      async "boots from the environment override, with retries"() {
        for (const blueprints of [esmBlueprints, cjsBlueprints]) {
          process.env[WP_CLI_PHAR_URL_ENV] = OVERRIDE_URL
          stubFetch(reply(502), reply(200, "custom phar"))
          const files = await boot(blueprints)
          assert.equal(Buffer.from(files.get("/tmp/wp-cli.phar")!).toString(), "custom phar")
          assert.deepEqual(requests, [OVERRIDE_URL, OVERRIDE_URL])
        }

        process.env[WP_CLI_PHAR_URL_ENV] = "https://github.com/example/builds/blob/main/wp-cli.phar"
        stubFetch(reply(200, "custom phar"))
        await loadWpCliPhar()
        assert.deepEqual(requests, ["https://github.com/example/builds/raw/main/wp-cli.phar"])
      },
      async "names the URL, cause, and attempt count in the final error"() {
        const attempts = MAX_SOURCE_DOWNLOAD_ATTEMPTS
        for (const [step, cause, count] of [
          [reply(503), "HTTP 503", `${attempts} attempts`],
          [refuse, "network error: fetch failed (ECONNRESET)", `${attempts} attempts`],
          [reply(404), "HTTP 404", "1 attempt"],
        ] as const) {
          stubFetch(step)
          await assert.rejects(loadWpCliPhar(missing), { message: `Failed to download wp-cli.phar ${WP_CLI_PHAR_URL}: ${cause} (after ${count}, final host ${PHAR_HOST})` })
          assert.equal(requests.length, Number.parseInt(count))
        }

        process.env[WP_CLI_PHAR_URL_ENV] = OVERRIDE_URL
        for (const blueprints of [esmBlueprints, cjsBlueprints]) {
          stubFetch(reply(503))
          await assert.rejects(boot(blueprints), (error: Error) => {
            assert.ok(error.message.includes(`Failed to download wp-cli.phar ${OVERRIDE_URL}: HTTP 503 (after ${attempts} attempts, final host mirror.example.test)`), error.message)
            return true
          })
        }
      },
    }

    console.warn = (message: string) => { warnings.push(message) }
    for (const [name, run] of Object.entries(tests)) {
      warnings = []
      delete process.env[WP_CLI_PHAR_URL_ENV]
      process.env[SOURCE_RETRY_DELAY_MS_ENV] = "1"
      await run()
      console.log(`ok - ${name}`)
    }
  })
} finally {
  globalThis.fetch = originalFetch
  console.warn = originalWarn
  for (const [name, value] of originalEnvironment) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

console.log("wp-cli phar source ok")
