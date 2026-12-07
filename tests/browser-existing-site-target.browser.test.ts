import assert from "node:assert/strict"
import { readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { createWordPressRuntime } from "../packages/runtime-playground/src/public.js"

const PASSWORD_ENV = "WP_CODEBOX_EXISTING_SITE_E2E_PASSWORD"
const PASSWORD = `existing-site-${process.pid}-${Date.now()}-secret`

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
}

test("browser-probe drives an existing WordPress site by site-url with wp-login.php auth and no runtime boot", { timeout: 300_000 }, async () => {
  const siteArtifacts = join(tmpdir(), `wp-codebox-existing-site-host-${process.pid}-${Date.now()}`)
  const probeArtifacts = join(tmpdir(), `wp-codebox-existing-site-probe-${process.pid}-${Date.now()}`)
  // The "existing site": a Playground server booted on its own, outside the probing runtime.
  const site = await createWordPressRuntime({
    environment: { version: "6.5", phpVersion: "8.0", blueprint: { steps: [] }, workers: 2 },
    policy: { network: "deny", filesystem: "sandbox", commands: ["wordpress.run-php"], secrets: "none", approvals: "never" },
    artifactsDirectory: siteArtifacts,
  })
  const probe = await createWordPressRuntime({
    environment: { version: "6.5", phpVersion: "8.0", blueprint: { steps: [] } },
    policy: { network: "deny", filesystem: "sandbox", commands: ["wordpress.browser-probe", "wordpress.browser-actions"], secrets: "none", approvals: "never" },
    artifactsDirectory: probeArtifacts,
  })
  process.env[PASSWORD_ENV] = PASSWORD

  try {
    const setup = await site.execute({
      command: "wordpress.run-php",
      args: [`code=wp_set_password(${JSON.stringify(PASSWORD)}, 1); echo get_userdata(1)->user_login;`],
      timeoutMs: 120_000,
    })
    assert.equal(setup.exitCode, 0, setup.stderr)
    const login = setup.stdout.trim()
    const siteUrl = (await site.info()).previewUrl
    assert.ok(siteUrl, "the separately booted Playground server must expose a URL")

    const result = await probe.execute({
      command: "wordpress.browser-probe",
      args: [
        `site-url=${siteUrl}`,
        "auth=wordpress-login",
        `login-user=${login}`,
        `login-password-env=${PASSWORD_ENV}`,
        "url=/wp-admin/",
        "wait-for=selector:#wpadminbar",
        "capture=performance,console,errors",
        "assert=exists:#wpadminbar",
        "assert=exists:body.wp-admin",
        "timeout=120s",
      ],
      timeoutMs: 180_000,
    })
    assert.equal(result.exitCode, 0, result.stderr || result.stdout)

    const probeInfo = await probe.info()
    assert.equal(probeInfo.previewUrl, undefined, "site-url must not boot the probing runtime")
    const browserDirectory = join(probeArtifacts, probeInfo.id, "files/browser")
    const summary = JSON.parse(await readFile(join(browserDirectory, "summary.json"), "utf8"))
    assert.deepEqual(summary.target, { kind: "existing-site", origin: `${new URL(siteUrl).origin}/`, disposable: false })
    assert.equal(summary.summary.target.disposable, false)
    assert.equal(summary.auth.mode, "wordpress-login")
    assert.equal(summary.auth.user, login)
    assert.ok(summary.auth.cookieCount > 0)
    assert.equal(summary.assertions.failed, 0)
    assert.equal(summary.assertions.passed, 2)
    assert.equal(new URL(summary.finalUrl).pathname, "/wp-admin/", "logged-in admin request must not bounce back to wp-login.php")
    assert.equal(summary.files.performance, "files/browser/performance.json")
    const performance = JSON.parse(await readFile(join(browserDirectory, "performance.json"), "utf8"))
    assert.ok(performance.peak, "performance artifact must carry peak metrics")

    const unsupported = await probe.execute({
      command: "wordpress.browser-probe",
      args: [`site-url=${siteUrl}`, "auth=wordpress-admin", "url=/wp-admin/"],
    }).then(() => undefined, (error: unknown) => error)
    assert.ok(unsupported instanceof Error)
    assert.match(unsupported.message, /unsupported on target existing-site/)
    assert.equal((unsupported as Error & { code?: string }).code, "unsupported-on-target")

    const mutation = await probe.execute({
      command: "wordpress.browser-actions",
      args: [`site-url=${siteUrl}`, "url=/"],
    }).then(() => undefined, (error: unknown) => error)
    assert.ok(mutation instanceof Error)
    assert.match(mutation.message, /requires allow-mutation=true/)

    await probe.collectArtifacts({ includeLogs: true, includeObservations: true })
    assert.equal((await probe.info()).previewUrl, undefined, "artifact collection must not boot the probing runtime")
    for (const file of await filesUnder(join(probeArtifacts, probeInfo.id))) {
      const contents = await readFile(file)
      assert.equal(contents.includes(PASSWORD), false, `login password leaked into ${file}`)
    }
  } finally {
    delete process.env[PASSWORD_ENV]
    await probe.destroy()
    await site.destroy()
    await rm(siteArtifacts, { recursive: true, force: true })
    await rm(probeArtifacts, { recursive: true, force: true })
  }
})
