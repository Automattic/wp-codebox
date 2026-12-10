import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, test } from "node:test"
import { promisify } from "node:util"

import { DEFAULT_WORDPRESS_VERSION, validateBrowserInteractionScript, type RuntimeCreateSpec } from "../packages/runtime-core/src/index.js"
import { playgroundBrowserSiteTarget } from "../packages/runtime-playground/src/browser-site-target.js"
import { type BrowserSession, BrowserSessionClosedError, BrowserSessionStepRefusedError, browserSessionHostTool, openBrowserSession } from "../packages/runtime-playground/src/browser-session.js"
import { startPlaygroundCliServer } from "../packages/runtime-playground/src/playground-cli-runner.js"
import type { PlaygroundCliServer } from "../packages/runtime-playground/src/preview-server.js"

const execFileAsync = promisify(execFile)
const repoRoot = resolve(import.meta.dirname, "..")
const cliEntry = join(repoRoot, "packages/cli/dist/index.js")

// Fixture pages are served by the local Playground; nothing reaches the public internet.
const FIXTURE_PLUGIN = `<?php
add_action( 'init', static function () {
	if ( 'POST' === ( $_SERVER['REQUEST_METHOD'] ?? '' ) && isset( $_POST['fixture_name'] ) ) {
		update_option( 'session_fixture_posted', sanitize_text_field( wp_unslash( $_POST['fixture_name'] ) ) );
	}
} );
add_action( 'template_redirect', static function () {
	$fixture = isset( $_GET['fixture'] ) ? sanitize_key( $_GET['fixture'] ) : '';
	if ( '' === $fixture ) {
		return;
	}
	header( 'Content-Type: text/html; charset=utf-8' );
	if ( 'a' === $fixture ) {
		echo '<!doctype html><html><head><title>Fixture A</title></head><body><h1>Page A</h1>';
		echo '<a id="to-b" href="/?fixture=b">Go to B</a>';
		echo '<button id="remember" type="button" onclick="document.cookie=\\'fixture_seen=yes; path=/\\';document.getElementById(\\'state\\').textContent=\\'remembered\\'">Remember</button>';
		echo '<p id="state">fresh</p>';
		echo '<form id="save" method="post" action="/?fixture=a"><label for="name">Name</label><input id="name" name="fixture_name" value=""><button type="submit">Save</button></form>';
		echo '<p>Posted: ' . esc_html( get_option( 'session_fixture_posted', 'none' ) ) . '</p>';
		echo '</body></html>';
		exit;
	}
	if ( 'frames' === $fixture || 'frame-limits' === $fixture ) {
		$embedded = '<h2>Embedded form</h2><input aria-label="Embedded input" oninput="this.nextElementSibling.textContent = this.value"><output></output>';
		echo '<!doctype html><title>Frame fixture</title><h1>Main form</h1><input aria-label="Main input">';
		if ( 'frame-limits' === $fixture ) {
			echo str_repeat( 'x', 13000 ) . str_repeat( '<input aria-label="Main filler">', 78 );
		}
		echo '<iframe title="Same-origin form &quot;A&quot; &gt;&gt;" name="not-preferred" src="/?fixture=frame-form"></iframe>';
		echo '<iframe name="embedded" sandbox="allow-scripts" srcdoc="' . esc_attr( $embedded ) . '"></iframe>';
		echo '<iframe hidden src="/?fixture=frame-form"></iframe>';
		echo '<iframe style="width:0;height:0;border:0" src="/?fixture=frame-form"></iframe>';
		exit;
	}
	if ( 'frame-form' === $fixture ) {
		echo '<!doctype html><h2>Same-origin form</h2><input name="duplicate" aria-label="Same-origin input" oninput="this.nextElementSibling.textContent = this.value"><output></output>';
		echo '<input name="duplicate" aria-label="Disabled decoy" disabled><input aria-label="ARIA-hidden decoy" aria-hidden="true">';
		echo '<input aria-label="CSS-hidden decoy" style="visibility:hidden"><input type="hidden" aria-label="Hidden input">';
		$nested = '<input aria-label="Nested input" oninput="this.nextElementSibling.textContent = this.value"><output></output>';
		echo '<iframe srcdoc="' . esc_attr( $nested ) . '"></iframe>';
		exit;
	}
	if ( 'b' === $fixture ) {
		$seen = isset( $_COOKIE['fixture_seen'] ) ? sanitize_key( $_COOKIE['fixture_seen'] ) : 'none';
		echo '<!doctype html><html><head><title>Fixture B</title></head><body><h1>Page B</h1><p>Cookie: ' . esc_html( $seen ) . '</p><a href="/?fixture=a">Back to A</a></body></html>';
		exit;
	}
} );
`

let root: string
let server: PlaygroundCliServer
let runtimeSpec: RuntimeCreateSpec
const opened: BrowserSession[] = []

async function open(options: Omit<Parameters<typeof openBrowserSession>[0], "target" | "runtimeSpec">): Promise<BrowserSession> {
  const session = await openBrowserSession({ target: playgroundBrowserSiteTarget(server), runtimeSpec, ...options })
  opened.push(session)
  return session
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "wp-codebox-browser-session-"))
  runtimeSpec = {
    backend: "wordpress-playground",
    environment: {
      kind: "wordpress",
      version: DEFAULT_WORDPRESS_VERSION,
      blueprint: { steps: [{ step: "writeFile", path: "/wordpress/wp-content/mu-plugins/session-fixture.php", data: FIXTURE_PLUGIN }] },
    },
    policy: { network: "deny", filesystem: "sandbox", commands: [], secrets: "none", approvals: "never" },
    artifactsDirectory: join(root, "runtime"),
  }
  server = await startPlaygroundCliServer(runtimeSpec, [])
})

after(async () => {
  // Failed assertions must not leave a browser holding the test process open.
  await Promise.all(opened.map(async (session) => await session.close().catch(() => undefined)))
  await server?.[Symbol.asyncDispose]()
  await rm(root, { recursive: true, force: true })
})

test("a browser session keeps one context across acts, refuses mutation without allow-mutation, and writes replayable evidence", { timeout: 300_000 }, async () => {
  const artifacts = join(root, "session-a")
  const session = await open({ artifactsDirectory: artifacts, startUrl: "/?fixture=a" })
  assert.deepEqual(session.grants, { interactive: true, input: false, mutation: false, evaluate: false })

  const first = await session.observe()
  assert.equal(first.ok, true)
  assert.equal(first.title, "Fixture A")
  assert.equal(first.path, "/?fixture=a")
  assert.equal(first.status, 200)
  assert.deepEqual(first.interactive, [
    { kind: "link", label: "Go to B", href: "/?fixture=b" },
    { kind: "button", label: "Remember" },
    { kind: "field", label: "Name", type: "text" },
    { kind: "button", label: "Save" },
  ])
  assert.ok(first.outline.some((heading) => heading.text === "Page A"))

  const remembered = await session.act([{ kind: "click", selector: "#remember" }])
  assert.equal(remembered.ok, true, remembered.error)
  assert.match(remembered.text, /remembered/)

  // The cookie set by the previous act is still in the context, so page B sees it server-side.
  const onB = await session.act([{ kind: "click", selector: "#to-b" }, { kind: "waitFor", selector: "text=Page B" }], { screenshot: true })
  assert.equal(onB.ok, true, onB.error)
  assert.equal(onB.path, "/?fixture=b")
  assert.equal(onB.title, "Fixture B")
  assert.match(onB.text, /Cookie: yes/)
  assert.ok(onB.screenshot, onB.screenshot_error)
  assert.ok((await stat(join(artifacts, onB.screenshot.artifact_path))).size > 0)

  const back = await session.act([{ kind: "back", waitFor: "load" }])
  assert.equal(back.ok, true, back.error)
  assert.equal(back.path, "/?fixture=a")
  assert.equal(back.title, "Fixture A")

  await assert.rejects(session.act([{ kind: "fill", selector: "#name", value: "mutated" }]), (error: unknown) => {
    assert.ok(error instanceof BrowserSessionStepRefusedError)
    assert.equal(error.diagnostic.requires, "allow-input")
    assert.equal(error.diagnostic.kind, "fill")
    return true
  })
  await assert.rejects(session.act([{ kind: "evaluate", expression: "1" }]), (error: unknown) => error instanceof BrowserSessionStepRefusedError && error.diagnostic.requires === "allow-evaluate")
  await assert.rejects(session.act([{ kind: "navigate", url: "https://example.com/" }]), (error: unknown) => error instanceof BrowserSessionStepRefusedError && error.diagnostic.requires === "navigation-scope")

  // A refused act changes nothing: the page and its state are where the last act left them.
  const afterRefusal = await session.observe()
  assert.equal(afterRefusal.path, "/?fixture=a")
  assert.doesNotMatch(afterRefusal.text, /Posted: mutated/)

  // Read-only sessions keep form posts inside the browser even when an interactive click submits.
  await session.act([{ kind: "click", text: "Save" }])
  const afterSubmit = await session.act([{ kind: "navigate", url: "/?fixture=a" }])
  assert.match(afterSubmit.text, /Posted: none/)

  const closed = await session.close()
  assert.equal(closed.reason, "closed")
  assert.equal(closed.refused_acts, 3)
  await assert.rejects(session.act([]), BrowserSessionClosedError)

  const steps = JSON.parse(await readFile(join(artifacts, closed.files.steps), "utf8"))
  assert.equal(validateBrowserInteractionScript(steps).valid, true, "steps.json must be a replayable steps-json script")
  assert.deepEqual(steps.slice(0, 6).map((step: { kind: string }) => step.kind), ["navigate", "click", "click", "waitFor", "back", "click"])
  assert.equal(steps.some((step: { kind: string }) => step.kind === "fill"), false, "refused steps are not replayed")

  const ledger = JSON.parse(await readFile(join(artifacts, closed.files.ledger), "utf8"))
  assert.equal(ledger.schema, "wp-codebox/browser-session-ledger/v1")
  assert.equal(ledger.entries.filter((entry: { status: string }) => entry.status === "refused").length, 3)

  const network = JSON.parse(await readFile(join(artifacts, closed.files.network_policy), "utf8"))
  assert.equal(network.read_only, true)
  assert.ok(network.blocked_methods >= 1, "the submitted form POST must be counted as blocked")
  for (const screenshot of closed.screenshots) assert.ok(existsSync(join(artifacts, screenshot)))
})

test("allow-input types into fields while the network stays read-only", { timeout: 300_000 }, async () => {
  const session = await open({ artifactsDirectory: join(root, "session-input"), startUrl: "/?fixture=a", args: ["allow-input=true"] })
  assert.deepEqual({ input: session.grants.input, mutation: session.grants.mutation }, { input: true, mutation: false })
  const filled = await session.act([{ kind: "fill", selector: "#name", value: "typed" }, { kind: "click", text: "Save" }])
  assert.equal(filled.ok, true, filled.error)
  const observed = await session.observe()
  assert.doesNotMatch(observed.text, /Posted: typed/, "the POST never left the browser")
  await assert.rejects(session.act([{ kind: "drag", from: "#name", to: { selector: "#remember" } }]), (error: unknown) => error instanceof BrowserSessionStepRefusedError && error.diagnostic.requires === "allow-mutation")
  await session.close()

  const readOnly = await open({ artifactsDirectory: join(root, "session-input-ro"), startUrl: "/?fixture=a", args: ["allow-input=true"], interactive: false })
  assert.equal(readOnly.grants.input, false, "a read-only session never types")
  await assert.rejects(readOnly.act([{ kind: "fill", selector: "#name", value: "x" }]), (error: unknown) => error instanceof BrowserSessionStepRefusedError && error.diagnostic.requires === "allow-input")
  await readOnly.close()
})

test("frame observations include usable fill selectors for visible embedded forms", { timeout: 300_000 }, async () => {
  const session = await open({ artifactsDirectory: join(root, "session-frames"), startUrl: false, args: ["allow-input=true"] })
  try {
    const observed = await session.act([{ kind: "navigate", url: "/?fixture=frames", waitFor: "load" }])
    assert.equal(observed.ok, true, observed.error)
    assert.equal(observed.title, "Frame fixture")
    assert.match(observed.text, /^Main form[\s\S]*Same-origin form[\s\S]*Embedded form/)
    assert.deepEqual(observed.outline.map(({ text }) => text), ["Main form", "Same-origin form", "Embedded form"])
    const [main, sameOrigin, embedded, nested] = observed.interactive
    assert.deepEqual(main, { kind: "field", label: "Main input", type: "text" })
    assert.deepEqual(observed.interactive.map(({ label }) => label), ["Main input", "Same-origin input", "Embedded input", "Nested input"])
    assert.match(sameOrigin?.frame ?? "", /iframe\[title=/)
    assert.match(embedded?.frame ?? "", /iframe\[name="embedded"\]/)
    assert.match(nested?.frame ?? "", /enter-frame >> css:light=iframe >> nth=0$/)
    const fills = [sameOrigin, embedded, nested].map((entry, i) => {
      assert.ok(entry?.frame)
      assert.ok(entry.selector?.startsWith(`${entry.frame} >> internal:control=enter-frame >> `))
      return { kind: "fill" as const, selector: entry.selector, value: `filled-frame-${i}` }
    })
    const filled = await session.act(fills)
    assert.equal(filled.ok, true, filled.error)
    for (const { value } of fills) assert.ok(filled.text.includes(value), `the input event in the target frame echoed ${value}`)

    const limited = await session.act([{ kind: "navigate", url: "/?fixture=frame-limits", waitFor: "load" }])
    assert.equal(limited.ok, true, limited.error)
    assert.equal(limited.text.length, 12_000)
    assert.equal(limited.text_truncated, true)
    assert.doesNotMatch(limited.text, /Same-origin form|Embedded form/)
    assert.equal(limited.interactive.length, 80)
    assert.deepEqual(limited.interactive.slice(0, 79).filter(({ frame }) => frame), [])
    assert.equal(limited.interactive[79]?.label, "Same-origin input")
  } finally {
    await session.close()
  }
})

test("allow-mutation grants write steps; idle TTL closes an abandoned session", { timeout: 300_000 }, async () => {
  const artifacts = join(root, "session-b")
  const session = await open({ artifactsDirectory: artifacts, startUrl: "/?fixture=a", args: ["allow-mutation=true"], idleTtlMs: 1_500 })
  assert.equal(session.grants.mutation, true)
  assert.equal(session.grants.input, true, "allow-mutation implies allow-input")
  const filled = await session.act([{ kind: "fill", selector: "#name", value: "granted" }, { kind: "click", text: "Save" }, { kind: "waitFor", waitFor: "load" }])
  assert.equal(filled.ok, true, filled.error)
  assert.match(filled.text, /Posted: granted/)

  await new Promise((resolveWait) => setTimeout(resolveWait, 3_000))
  assert.equal(session.info().status, "closed")
  assert.equal(session.info().close_reason, "idle-timeout")
  assert.ok(existsSync(join(artifacts, "browser-session/ledger.json")))
})

test("a read-only host tool refuses interactive steps; the interactive grant runs them on the session", { timeout: 300_000 }, async () => {
  const session = await open({ artifactsDirectory: join(root, "session-c"), startUrl: false })
  try {
    const readOnly = browserSessionHostTool(session, { name: "client/page_view", screenshot: false })
    const viewed = await readOnly.handler({ path: "/?fixture=a" }) as { title: string }
    assert.equal(viewed.title, "Fixture A")
    await assert.rejects(Promise.resolve(readOnly.handler({ steps: [{ kind: "click", selector: "#to-b" }] })), /read-only/)

    const interactive = browserSessionHostTool(session, { name: "client/page_act", interactive: true, screenshot: false })
    const clicked = await interactive.handler({ steps: [{ kind: "click", selector: "#to-b" }, { kind: "waitFor", selector: "text=Page B" }] }) as { title: string }
    assert.equal(clicked.title, "Fixture B")
    await assert.rejects(Promise.resolve(interactive.handler({ steps: [{ kind: "fill", selector: "#name", value: "x" }] })), BrowserSessionStepRefusedError)
  } finally {
    await session.close()
  }
})

test("the browser-session CLI drives open, act, observe, and close against a local site-url", { timeout: 300_000, skip: existsSync(cliEntry) ? false : "packages/cli is not built" }, async () => {
  const registry = join(root, "cli-registry")
  const artifacts = join(root, "cli-artifacts")
  const run = async (args: string[]) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, "browser-session", ...args, "--json"], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
      return { code: 0, body: JSON.parse(stdout) }
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string }
      return { code: failure.code ?? 1, body: failure.stdout ? JSON.parse(failure.stdout) : { stderr: failure.stderr } }
    }
  }
  const lookup = ["--registry", registry, "--session-id", "cli_session"]
  const opened = await run(["open", "--site-url", server.serverUrl, "--url", "/?fixture=a", "--registry", registry, "--artifacts", artifacts, "--session-id", "cli_session", "--idle-ttl", "2m"])
  assert.equal(opened.code, 0, JSON.stringify(opened.body))
  assert.equal(opened.body.status, "open")
  assert.equal(opened.body.token, undefined, "the control token is never printed")
  try {
    const clicked = await run(["act", ...lookup, "--steps-json", JSON.stringify([{ kind: "click", selector: "#to-b" }, { kind: "waitFor", selector: "text=Page B" }])])
    assert.equal(clicked.code, 0, JSON.stringify(clicked.body))
    assert.equal(clicked.body.title, "Fixture B")

    const refused = await run(["act", ...lookup, "--steps-json", JSON.stringify([{ kind: "type", selector: "#name", value: "x" }])])
    assert.equal(refused.code, 1)
    assert.equal(refused.body.diagnostics[0].code, "browser-session-step-refused")

    const observed = await run(["observe", ...lookup])
    assert.equal(observed.body.path, "/?fixture=b")
  } finally {
    const closed = await run(["close", ...lookup])
    assert.equal(closed.code, 0, JSON.stringify(closed.body))
    assert.equal(closed.body.status, "closed")
    assert.ok(existsSync(join(artifacts, closed.body.files.steps)))
  }
  const status = await run(["status", ...lookup])
  assert.equal(status.body.status, "closed")
})
