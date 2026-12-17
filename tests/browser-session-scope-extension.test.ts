import assert from "node:assert/strict"
import { test } from "node:test"
import { browserPreviewNavigationScope, browserPreviewNetworkDecision, browserPreviewTopology } from "../packages/runtime-playground/src/browser-preview-routing.js"
import { planBrowserSessionScopeExtension } from "../packages/runtime-playground/src/browser-session-scope-extension.js"

const origin = "https://signup.example.test"
const site = "new-site.example.test"

function topology() {
  return browserPreviewTopology(["network-policy=block", "allow-host=existing.example.test"], undefined, origin)
}

test("extensions stage exact navigation and network hosts independently and report additions", () => {
  const { networkPolicy, navigationScope } = topology()
  const url = `https://${site}/wp-admin/`
  const navigate = planBrowserSessionScopeExtension(networkPolicy, { navigateHosts: [site.toUpperCase(), site] }, 0, 2)
  assert.ok("policy" in navigate)
  assert.deepEqual(navigate.added, [{ host: site, kind: "navigate", act_index: 2 }])
  assert.equal(navigationScope.resolve(url, origin).allowed, false)
  assert.equal(browserPreviewNavigationScope(origin, navigate.policy).resolve(url, origin).reason, "declared-navigation-host")
  assert.equal(browserPreviewNetworkDecision(url, navigate.policy, "script").policyDecision, "blocked")

  const allow = planBrowserSessionScopeExtension(networkPolicy, { allowHosts: [site, "existing.example.test"] }, 0, 3)
  assert.ok("policy" in allow)
  assert.deepEqual(allow.added, [{ host: site, kind: "allow", act_index: 3 }])
  const scope = browserPreviewNavigationScope(origin, allow.policy)
  assert.equal(scope.resolve(url, origin).allowed, false)
  assert.equal(browserPreviewNetworkDecision(url, allow.policy, "script").policyReason, "declared-allow-host")
  const other = `https://child.${site}/`
  assert.equal(scope.resolve(other, origin).allowed, false)
  assert.equal(browserPreviewNetworkDecision(other, allow.policy, "script").policyDecision, "blocked")
  assert.equal(browserPreviewNetworkDecision(url, { ...allow.policy, blockHosts: new Set([site]) }, "script").policyReason, "declared-block-host")
})

test("invalid hosts refuse the entire extension", () => {
  const { networkPolicy } = topology()
  for (const invalid of ["*.example.test", "127.0.0.1", "127.1", "0x7f000001", "[::1]", `${site}:443`, `https://${site}`, `${site}/`, `${site},other.test`, "bad..test", "-bad.test", "", "site test"]) {
    const result = planBrowserSessionScopeExtension(networkPolicy, { navigateHosts: [site], allowHosts: [invalid] }, 0, 1)
    assert.ok("message" in result, invalid)
    assert.match(result.message, /exact hostname/)
    assert.equal(networkPolicy.navigateHosts.size, 0)
    assert.deepEqual([...networkPolicy.allowHosts], ["existing.example.test"])
  }
})

test("act and lifetime bounds count new entries across both lists but ignore repeats", () => {
  let { networkPolicy } = topology()
  const names = Array.from({ length: 32 }, (_, index) => `site-${index}.test`)
  const tooMany = planBrowserSessionScopeExtension(networkPolicy, { navigateHosts: names.slice(0, 16), allowHosts: [names[0]] }, 0, 1)
  assert.ok("message" in tooMany)
  assert.match(tooMany.message, /at most 16 host additions per act/)

  let count = 0
  for (const options of [{ navigateHosts: names.slice(0, 16) }, { allowHosts: names.slice(0, 16) }, { navigateHosts: names.slice(16) }, { allowHosts: names.slice(16) }]) {
    const result = planBrowserSessionScopeExtension(networkPolicy, options, count, count / 16 + 1)
    assert.ok("policy" in result)
    assert.equal(result.added.length, 16)
    count += result.added.length
    networkPolicy = result.policy
  }
  assert.equal(count, 64)
  const overLifetime = planBrowserSessionScopeExtension(networkPolicy, { allowHosts: [site] }, count, 5)
  assert.ok("message" in overLifetime)
  assert.match(overLifetime.message, /at most 64 host additions over the session lifetime/)
  const repeat = planBrowserSessionScopeExtension(networkPolicy, { navigateHosts: names, allowHosts: names }, count, 6)
  assert.deepEqual(repeat, { added: [], policy: networkPolicy })
})
