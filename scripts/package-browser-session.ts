/**
 * Builds `dist/wp-codebox-browser-session-<version>.tgz`: `browser-session` for existing sites as one JavaScript file,
 * for apps that already have Node.js and Playwright. The full CLI is hundreds of megabytes, mostly PHP builds that only
 * a site WP Codebox starts itself needs. Bundles the compiled packages, so build first.
 */
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"

import { build, type Plugin } from "esbuild"

const repoRoot = resolve(import.meta.dirname, "..")

/** What the package's own commands never reach. Loading one by mistake says so instead of failing oddly. */
const withoutPlayground: Plugin = {
  name: "without-playground",
  setup(build) {
    build.onResolve({ filter: /^@(?:wp-playground|php-wasm)\// }, ({ path }) => ({ path, namespace: "without-playground" }))
    build.onLoad({ filter: /.*/, namespace: "without-playground" }, ({ path }) => ({
      loader: "js",
      contents: `const missing = () => { throw new Error(${JSON.stringify(`${path} is not in the WP Codebox browser-session package.`)}) }
module.exports = new Proxy({}, { get: (_, key) => (key === "__esModule" ? undefined : class { constructor() { missing() } static get [Symbol.toPrimitive]() { return missing } }) })`,
    }))
  },
}

export async function packageBrowserSession(outputDirectory = join(repoRoot, "dist")): Promise<string> {
  const manifest = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { version: string; license?: string; dependencies: Record<string, string> }
  const staging = await mkdtemp(join(tmpdir(), "wp-codebox-browser-session-"))
  const root = join(staging, "package")
  try {
    await mkdir(join(root, "dist"), { recursive: true })
    await build({
      entryPoints: [join(repoRoot, "packages", "cli", "dist", "browser-session-cli.js")],
      outfile: join(root, "dist", "cli.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      // The app's own Playwright. sharp is only for comparing and composing images, which this package does not offer.
      external: ["playwright", "sharp"],
      plugins: [withoutPlayground],
      // Bundled CommonJS modules call require().
      banner: { js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
      minifySyntax: true,
      minifyWhitespace: true,
      logLevel: "error",
    })
    await writeFile(join(root, "package.json"), `${JSON.stringify({
      name: "wp-codebox-browser-session",
      version: manifest.version,
      description: "Drive a headless browser on an existing WordPress site: WP Codebox's browser-session, without Playground.",
      ...(manifest.license ? { license: manifest.license } : {}),
      type: "module",
      bin: { "wp-codebox-browser-session": "dist/cli.mjs" },
      engines: { node: ">=22" },
      peerDependencies: { playwright: manifest.dependencies.playwright },
    }, null, 2)}\n`)
    await cp(join(repoRoot, "LICENSE"), join(root, "LICENSE"))
    await mkdir(outputDirectory, { recursive: true })
    const artifact = join(outputDirectory, `wp-codebox-browser-session-${manifest.version}.tgz`)
    await promisify(execFile)("tar", ["-czf", artifact, "-C", staging, "package"])
    return artifact
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) console.log(await packageBrowserSession())
