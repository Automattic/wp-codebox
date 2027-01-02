# CLI Reference

Every `wp-codebox` command, with its arguments and output contract. The live
sources of truth are `wp-codebox --help`, `wp-codebox commands --json` (runtime
and recipe commands with their accepted arguments), and `wp-codebox schema
recipe --json`; this page explains how the commands behave.

## `commands`

Discover the supported runtime and recipe commands without launching Playground.

```bash
npm run wp-codebox -- commands --json
```

JSON output uses `wp-codebox/command-catalog/v1` and includes each command id, description, accepted args, known output shape, and runtime policy requirement. Human output is a concise command list.

## `schema recipe`

Print the JSON Schema for `wp-codebox/workspace-recipe/v1` without reading a recipe or launching Playground.
The canonical schema source is `createWorkspaceRecipeJsonSchema()` in `@automattic/wp-codebox-core`, next to the `WorkspaceRecipe` TypeScript contract; the CLI injects its current recipe command ids into that shared schema factory.

```bash
npm run wp-codebox -- schema recipe --json
```

The schema covers `runtime`, `inputs.mounts`, `inputs.workspaces`, `inputs.extra_plugins`, `inputs.secretEnv`, `workflow.steps`, and `artifacts`.

## `wordpress-source`

Materialize WordPress core source files on the host without booting a site. Tools that load core directly (for example PHP smoke tests that require `wp-includes/html-api/*`) get the same WordPress WP Codebox boots in Playground.

```bash
npm run wp-codebox -- wordpress-source --wp 7.1.2 --json
```

`--wp` accepts an exact version such as `7.1.2` or `latest` (the default). The query resolves through the same release resolver and validated archive cache Playground startup uses (`${version}.zip` in `WP_CODEBOX_PLAYGROUND_WORDPRESS_CACHE_DIR`, default `~/.wordpress-playground`). The archive is extracted once per version to `<archive cache>/source/<version>/wordpress`: extraction is staged in a sibling directory, verified against `wp-includes/version.php` (`$wp_version` must equal the resolved version), and renamed into place, so concurrent callers never observe a partial tree. Later calls reuse the verified tree.

Without `--json`, stdout is the source root path only. With `--json`, stdout is exactly one object:

```json
{"schema":"wp-codebox/wordpress-source/v1","version":"7.1.2","root":"/home/me/.wordpress-playground/source/7.1.2/wordpress","archive":"/home/me/.wordpress-playground/7.1.2.zip","sourceUrl":"https://wordpress.org/wordpress-7.1.2.zip"}
```

Diagnostics go to stderr. Failures (offline, unknown version, invalid archive) exit non-zero with a message on stderr and no stdout.

## `run`

Run one command in a disposable runtime.

```bash
npm run wp-codebox -- run \
  --mount <host-path>:<sandbox-path>[:readonly|readwrite] \
  --command <command> \
  --arg <key=value> \
  --preview-port <local-port> \
  --preview-bind 127.0.0.1 \
  --preview-public-url <public-tunnel-url> \
  --json
```

Frequently used runtime commands follow; `wp-codebox commands --json` lists every command with its accepted arguments, output shape, and policy requirement.

- `inspect-mounted-inputs`: list mounted input entries from inside Playground.
- `wordpress.run-php`: run PHP; accepts `code=<php>` or `code-file=<path>`. It can opt into bounded command diagnostics with `capture-diagnostics=wpdb-queries` or a recipe step `diagnostics` object; captured `$wpdb->queries` fingerprints are capped and linked as a `wp-codebox/command-diagnostics/v1` artifact from the command result.
- `wordpress.wp-cli`: run WP-CLI; accepts `command='wp option get home'` or plain args.
- `wordpress.ability`: execute a registered WordPress Ability; accepts `name=<ability>` and optional JSON `input=<object>`.
- `wordpress.plugin-setup`: install or list WordPress.org plugins inside the contained runtime; accepts `action=install|list`, `plugin=<slug>` or `slug=<slug>`, and optional `activate=true`/`network=true`. Paths, URLs, and package files are rejected.
- `wordpress.plugin-state`: report, activate, or deactivate an installed plugin inside the contained runtime; accepts `action=report|status|activate|deactivate` plus `plugin`, `slug`, `file`, or a plugin-contained `path`.
- `wordpress.ensure-plugin-active`: ensure an installed plugin is active inside the contained runtime; accepts `plugin`, `slug`, `file`, or a plugin-contained `path`, and uses the same activation contract as `wordpress.plugin-state action=activate`.
- `wordpress.theme-setup`: install, switch, or list WordPress.org themes inside the contained runtime; accepts `action=install|switch|list`, `theme=<slug>` or `slug=<slug>`, and optional `activate=true`. Paths, URLs, and package files are rejected.
- `wordpress.phpunit`: run a mounted plugin's or theme's PHPUnit suite; accepts `plugin-slug=<slug>` (or explicit `code`/`code-file`) plus `component-type=plugin|theme`, `test-file`, `autoload-file`, `tests-dir`, and `phpunit-xml`.
- `wordpress.core-phpunit`: run WordPress core's PHPUnit suite against a mounted `wordpress-develop` checkout; accepts `core-root`, `tests-dir`, `phpunit-xml`, `test-file`, `autoload-file`, and `multisite`. **Precondition:** the mounted checkout must already have Composer dev dependencies installed — see below.
- `wordpress.simulated-admin-page-load` and `wordpress.simulated-frontend-page-load`: simulate admin/frontend page loads in-process.
- `wordpress.server-page-load`: load `surface=admin|frontend` plus `path=<path>` or `url=<path-or-url>` through the live preview HTTP server without a browser. Its performance observation is marked `source=server-http` and `kind=server-page-load`.
- `wordpress.browser-page-load`: load `surface=admin|frontend` plus `path=<path>` or `url=<path-or-url>` in Playwright by wrapping `wordpress.browser-probe`.
- `wordpress.browser-probe`: boot the live preview, visit `url=<path-or-url>` with Playwright, and capture generic browser replay/audit evidence under `files/browser/`.
- `wordpress.browser-actions`: boot the live preview, drive it with an ordered interaction script (`steps-json`) or bounded adaptive exploration, optionally classify accessibility/keyboard/focus failures, and capture replay/audit evidence under `files/browser/`.

`wordpress.run-php` loads `/wordpress/wp-load.php` by default. Use `--arg bootstrap=none` for raw PHP.

`wordpress.wp-cli` automatically enables Playground's `wp-cli` extra library when the command is allowed by runtime policy. WP-CLI is bundled with WP Codebox, so this needs no download. Set `WP_CODEBOX_WP_CLI_PHAR_URL` to download a different `wp-cli.phar` instead; transient failures are retried as described in [Source download retries and cache](#source-download-retries-and-cache).

`wordpress.core-phpunit` **requires the mounted `wordpress-develop` checkout to already have its Composer dev dependencies installed** before you mount it. WordPress core's `tests/phpunit/includes/bootstrap.php` hard-requires the test toolchain (PHPUnit plus the Yoast PHPUnit Polyfills at `vendor/yoast/phpunit-polyfills/phpunitpolyfills-autoload.php`) and `die()`s if it is absent — a freshly cloned `wordpress-develop` tree has **no `vendor/`**. Run `composer install` (or `composer update -W`) inside the checkout first, or mount a checkout that already has `vendor/`. WP Codebox does **not** silently fetch these dependencies for you (sandbox network downloads remain gated behind `WP_CODEBOX_ALLOW_NETWORK_DOWNLOADS=1`). When the toolchain is missing, the command now fails with a clear, structured error naming the missing paths instead of crashing with an opaque "crashed before producing a structured response" — the pre-flight check runs before core's bootstrap, and a mid-`require` `die()` is captured via output buffering + a shutdown handler so diagnostics always reach `files/core-phpunit/.pg-test-result.txt`.

## Bounded Host Node Heap Profiles

Memory-heavy recipes can declare a bounded V8 old-space requirement under `runtime.hostNodeHeap`:

```json
"hostNodeHeap": { "minimumMiB": 12288, "maximumMiB": 16384 }
```

`recipe-run` compares this profile with Node's effective V8 heap limit before boot. When insufficient, it prints the supported replay option. Replay through WP Codebox:

```sh
wp-codebox recipe-run --recipe recipe.json --host-node-heap-mb=12288
```

The option must remain within the profile bounds; WP Codebox never selects an unbounded heap. Runtime failure evidence distinguishes host V8 heap exhaustion from PHP.wasm memory exhaustion.

`wordpress.browser-probe` accepts `wait-for=domcontentloaded|load|networkidle|selector:<selector>|duration`, `duration=<n>s`, `viewport=<width>x<height>` (for example `viewport=390x844`), `pre-page-script=<js>`, repeated `assert=<assertion>` arguments, and `capture=console,errors,html,network,performance,memory,screenshot`. Use `pre-page-script` for controlled capability mocks that page scripts must observe during startup, such as `ApplePaySession`, `PaymentRequest`, wallet availability probes, or other browser/payment feature state. The script is installed with Playwright before navigation and before application scripts run; artifact summaries preserve only its SHA-256 and byte length, not the source. Assertions support `exists:<selector>`, `not-exists:<selector>`, `visible:<selector>`, `hidden:<selector>`, `count:<selector><op><number>`, `text:<selector> contains <text>`, `attr:<selector>[name][=value]`, `no-console-errors`, `no-page-errors`, and `no-errors`; prefix with `advisory:` to record a failing assertion without failing the probe. Assertion results are included in the command JSON and `summary.json`, and non-advisory failures fail the command after artifacts are written. It records machine-readable evidence refs such as `files/browser/console.jsonl`, `files/browser/errors.jsonl`, `files/browser/network.jsonl`, `files/browser/performance.json`, `files/browser/memory.json`, `files/browser/checkpoints.jsonl`, `files/browser/snapshot.html`, `files/browser/screenshot.png`, and `files/browser/summary.json` when those captures are enabled. The summary includes requested/final URLs, effective viewport/device metadata, optional pre-page script metadata, HTML and screenshot hashes, assertion results, network event counts, optional final/peak browser memory and performance summaries, and a generic `artifact-backed|partial|diagnostic-only` replayability classification. Performance and memory captures use generic browser/CDP data only: JS heap when available, CDP `Performance.getMetrics`, CDP DOM counters, DOM/resource counts and byte totals, and long task counts/duration. Probe scripts may call `window.__wpCodeboxProbeCheckpoint(name, metadata)` when `performance` or `memory` capture is enabled to record named generic checkpoint snapshots. WP Codebox intentionally keeps these browser evidence fields generic; consumers such as eval harnesses may interpret them without WP Codebox adding scoring, grading, or benchmark semantics.

`wordpress.layout-sweep` measures caller-supplied containers and items across a continuous width range. It is not tied to a specific block. Pass `url`, `container-selector`, and `item-selector` (`:scope` is evaluated against each container). Optional inputs are `min-width` (320), `max-width` (1920), `profile=quick|deep`, `seed`, `concurrency`, `timeout`, and `scenarios`. Core scenarios are `sweep`, `history`, `storm`, `heights`, and `drag`. Perturbations are `text-scale:<percent>`, `block-fonts`, `long-text:<ratio>`, and `dpr:<n>`. Defaults are `sweep,history,storm,heights`. A width is settled when two consecutive animation frames report identical geometry; settling does not use timers. The quick profile sweeps a 16px grid, bisects mode or finding changes to 1px, and narrows height deviations until they are 2px apart. Container mode is read from the custom property named by `mode-property` (default `--layout-mode`), so a caller can point it at a component's own breakpoint signal, such as `--canvas-viewport`.

Finding kinds are `overflow` (text glyph extents past the item, measured with Range client rects), `leak` (text past the container), `overlap` (new relative to the widest width in the same mode), `collapsed`, `tiny-text`, `distort`, `hscroll`, `jump`, `hysteresis`, `history`, `storm`, `unstable`, and `error`. Page errors and console errors are findings; 4xx assets are listed separately by URL. `accepted` is a JSON array of `{kind, container, item}` identities reported as `suppressed`. The command emits `wp-codebox/layout-sweep/v1` plus `files/browser/layout-sweep/summary.json` and `files/browser/layout-sweep/findings.json`. Each group is a `wp-codebox/layout-sweep-finding/v1` record with a stable identity of kind + container + item, with scenarios, count, width range, worst magnitude, sample, and replay args. `drag` reports CDP layout, style, and script time per step. Findings never fail the command; `status` is `failed` when any group is unsuppressed and consumers such as a fuzz gate apply pass/fail policy, as with `wordpress.visual-compare`. The same seed reproduces the same report.

`wordpress.visual-compare` URL captures default to `reduced-motion=true`, `animations=freeze`, and `block-external-requests=true`. Use `frozen-time=<timezone-bearing ISO-8601>` to make page wall-clock time deterministic. Accepted inputs use `YYYY-MM-DDTHH:mm:ss(.sss)(Z|+HH:MM)` and evidence records the canonical UTC millisecond value, such as `2020-01-01T00:00:00.000Z`. Use `capture-style=<CSS>` for a bounded 16 KiB capture-only stylesheet. The summary records the effective capture contract, actual viewport, blocked and failed request outcomes, readiness duration, and font readiness. Layout diagnostics classify an identical y-offset across at least two unchanged in-flow anchors as an `anchor-proven global origin offset`; height, gap, added/removed, and non-uniform offset changes remain reflow evidence.

For synthetic web performance investigations, enable `capture=performance` and use `profile=low-end-mobile-slow-4g` or `throttle=low-end-mobile-slow-4g` to apply a deterministic Chromium CPU/network profile before navigation. Performance artifacts include navigation timing, TTFB, FCP, LCP, resource timing, long tasks, CLS, and DOM metrics. Budget assertions may use promoted `browser_*` metric names or short web-performance aliases, for example `assert=lcp_ms<=2500`, `assert=fcp_ms<=1800`, `assert=ttfb_ms<=800`, and `assert=nav_duration_ms<=5000`.

`navigate-host=<hosts>` explicitly permits top-level navigation to the listed external hosts for `wordpress.browser-probe`, `wordpress.browser-actions`, and `wordpress.browser-scenario`. It is separate from `allow-host`: navigability does not grant access to other network requests, and redirects to unlisted external hosts remain blocked. The network-policy summary records the navigable host list. `allow-host` continues to grant network access under the network policy but does not by itself permit external top-level navigation. An `allow-host` host may still load as a document inside an iframe, such as an API proxy frame on another subdomain, because a frame cannot move the page.

`wordpress.browser-actions` drives the preview with an ordered interaction script so Codebox can prove a plugin still *works* under interaction, not just that it renders. Pass the script as `steps-json=<array>` (inline JSON, or `@<path>` to read it from a file). Each step is a thin, stable mapping over a Playwright locator action — this is not a test-runner DSL.

Action journeys and adaptive exploration can declare their browser context with `browser-environment-json=<object>` (inline or `@<path>`) or the compatible `device`, `viewport`, `device-scale-factor`, `is-mobile`, `has-touch`, `user-agent`, `permissions`, `locale`, `timezone`, and `geolocation-*` arguments. These controls are applied when the Playwright context is created, so mobile/touch emulation and granted, denied, or prompt geolocation remain active for the full journey. Action summaries keep requested configuration, provider-resolved configuration, and browser-observed state separate, with explicit unsupported and inconclusive dimensions. `wordpress.browser-scenario` accepts the same arguments or an `environment` object inside `scenario-json`; probe collection and authored actions share one owned context/page, while multi-actor scenarios create one isolated configured context per actor.

For `wordpress.browser-actions capture=video`, `video-size=<width>x<height>` sets the WebM recording dimensions without changing its format or encoding. When omitted, recordings use the CSS viewport size. Playwright's recorder captures at CSS pixels and pads any larger frame, so `video-size` can only scale a recording down; upscale with an encoder afterwards when a higher-resolution output is needed. Requested dimensions are capped at 8,294,400 pixels total with aspect ratio preserved. Video step records include `videoOffsetMs: { startMs, endMs }` relative to recording start; named `screenshot` steps and steps with a non-empty free-form `marker` label appear in the `video.markers` timeline in `action-summary.json`.

Step kinds: `navigate` (`url`, optional `waitFor=domcontentloaded|load|networkidle`, optional `block` patterns; see [Blocking requests](#blocking-requests)), `back`/`forward`/`reload` (traverse or reload the page's own history; optional `waitFor=domcontentloaded|load|networkidle`), `click`/`hover` (element target or `text`), `fill`/`type` (element target, `value`), `press` (`key`, optional element target), `drag` (element target or `from` as a selector string or locator object; `to` as a locator object or `{ "x": n, "y": n }`), `select` (element target, `value` or `values`), `scroll` (element target, `position=top|bottom`, or `by: {x,y}`), `waitFor` (element target or `waitFor=domcontentloaded|load|networkidle|duration|selector:<sel>`), `evaluate` (`expression`, optional `assert`, `as`, `maxResultBytes`), `expect` (element target, optional `state=visible|hidden|attached|detached|enabled|disabled|checked|unchecked|editable`), `annotate` (element target for highlight, spotlight, arrow, or anchored label; labels also accept a locator object in `anchor`; no target for fixed caption or clear), `screenshot` (optional `name` and boolean `fullPage`; defaults to `true`, except with `capture=video` when it defaults to `false` to keep viewport-sized video frames. Set `fullPage: true` explicitly to request a full-document screenshot while recording), and `blockRequests`/`unblockRequests` (see [Blocking requests](#blocking-requests)). Every step may set its own `timeout=<n>s`; the command also accepts a global `step-timeout=<n>s` (per step) and `timeout=<n>s` (total-script budget). Both are bounded and deterministic — the run stops cleanly on the first failing step, with no silent partial success.

In both `browser-session act` and `browser-actions`, choose one element targeting mode: `selector`, `role` plus accessible `name`, or `label` (Playwright's `getByLabel`). `click` and `hover` also accept `text`. Set `exact: true` for whole-string, case-sensitive name or label matching. For example, use `{"kind":"click","role":"button","name":"Site settings"}` or `{"kind":"fill","label":"Port","value":"8890"}`. Use the session observation's interactive labels as accessible names, or target fields by `label`. Strict-mode errors report matches by role and accessible name; use `nth` (zero-based, negative from the end) to select one explicitly.

Annotations render in a pointer-transparent, isolated shadow overlay and do not require the `evaluate` policy grant. They follow element targets through scrolling. Use `id` to replace or later clear an annotation, `durationMs` for automatic removal, `animate` (`fade`, `draw`, or `none`), and run-level `annotation-theme-json=<object|@file>` (`accentColor`, `textColor`, `background`, `fontFamily`, `fontSize`, `strokeWidth`, `radius`) to customize appearance. Arrow `direction` identifies the side/corner from which the SVG arrow points toward its target. A full journey can sequence generic callouts and clear them when finished:

```jsonc
[
  { "kind": "navigate", "url": "/" },
  { "kind": "annotate", "id": "focus", "shape": "highlight", "selector": "button.save", "style": { "variant": "ring", "padding": 8 } },
  { "kind": "annotate", "shape": "label", "text": "Select this control to continue", "anchor": { "selector": "button.save", "placement": "top" } },
  { "kind": "annotate", "shape": "arrow", "selector": "button.save", "direction": "bottom-left", "animate": "draw" },
  { "kind": "click", "selector": "button.save" },
  { "kind": "annotate", "shape": "caption", "text": "Changes are saved", "position": "bottom", "durationMs": 1800 },
  { "kind": "annotate", "clear": ["focus"] }
]
```

Opt in to human-paced presentation with `presentation-json=<object>` (or `@<path>`). It supports `pointer: { enabled, style: "arrow"|"dot"|"touch", size, color }`, `clickFeedback: "ripple"|"pulse"`, `motion: { moveDurationMs, easing }`, and `typing: { delayMs, applyToFill }`. The pointer lives in an isolated, non-hit-testable shadow overlay and is reinstalled at document startup on navigation. Presentation actions bring targets into view and move to their center; typing is character-paced, while fills remain instant unless `applyToFill` is true. Add a `scroll` step with `selector`, `position: "top"|"bottom"`, or `by: {x,y}`, plus optional `behavior`, `durationMs`, and `block`; scrolling waits for the viewport to settle.

```json
{"steps-json":[{"kind":"scroll","selector":"#details","behavior":"smooth"},{"kind":"click","selector":"#continue"}],"presentation-json":{"pointer":{"enabled":true,"style":"dot","color":"#e11d48"},"clickFeedback":"ripple","motion":{"moveDurationMs":350},"typing":{"delayMs":45}}}
```

The arbitrary-JS `evaluate` step is policy-gated **separately** from the non-JS interaction steps: a script containing `evaluate` requires `wordpress.browser-actions.evaluate` in the runtime policy in addition to `wordpress.browser-actions`. Click/fill/drag/expect and friends never require the extra grant, so a consumer can allow UI driving while still forbidding arbitrary page JS.

It records `files/browser/steps.jsonl` (per-step index, kind, selector, ok/fail, timing, and any named screenshot or bounded `evaluate` output), `files/browser/action-summary.json` (with a machine-readable `assertions` block of `total`/`passed`/`failed` plus each `expect`/`evaluate` result), named `files/browser/screenshot-<name>.png` captures, and optional `console`, `errors`, `network`, `html`, and `screenshot` artifacts (capture defaults to `steps,console,errors,network,html,screenshot`; `actions` is accepted as an alias for `steps`). Failures identify the failed step index/kind in `steps.jsonl`, include serialized browser errors, and still write the requested audit artifacts when possible. Existing navigate-only invocations (just `url=`, no `steps-json`) behave exactly as before.

```jsonc
// steps-json: open the editor, drive the crop modal, assert it still works, capture it
[
  { "kind": "click",      "selector": "role=button[name='Social']" },
  { "kind": "waitFor",    "selector": ".reactEasyCrop_Container" },
  { "kind": "drag",       "from": ".reactEasyCrop_CropArea", "to": { "x": 40, "y": 40 } },
  { "kind": "fill",       "selector": "#caption", "value": "smoke test" },
  { "kind": "evaluate",   "expression": "document.querySelector('.crop').isConnected", "assert": true },
  { "kind": "expect",     "selector": ".crop-confirm", "state": "visible" },
  { "kind": "screenshot", "name": "after-crop" }
]
```

WP Codebox defaults to WordPress `latest` because the agent and AI plugin stacks need the current WordPress runtime surface. Override with `--wp trunk`, `--wp nightly`, or another supported runtime version.

`--preview-port` fixes the local WP Codebox proxy port for tunnel/proxy wiring. Omit it to keep the current random-port behavior from the runtime backend. `--preview-bind` changes that fixed-port proxy bind address and requires `--preview-port`; it does not change the backend server bind. `--preview-public-url` is metadata and site-url alignment only; it does not make a loopback-only preview reachable without a tunnel/proxy or explicit proxy bind.

## `boot`

Boot a disposable contained WordPress runtime for interactive sandbox review without running a workflow step.

```bash
npm run wp-codebox -- boot \
  --mount <host-path>:<sandbox-path>[:readonly|readwrite] \
  --blueprint ./playground-blueprint.json \
  --artifacts ./artifacts \
  --preview-hold-seconds 15m \
  --preview-port 4173 \
  --preview-public-url https://example-tunnel.test/ \
  --json
```

`boot` accepts the same mount, WordPress version, policy, artifact, fixed preview port, and public preview URL setup used by the runtime commands. `--blueprint` accepts inline JSON or a path to a contained-runtime blueprint JSON file. `--preview-hold-seconds` uses the same duration syntax and operator-configurable cap as `run --preview-hold-seconds`.

The JSON output uses `wp-codebox/boot/v1` and includes runtime information plus the collected artifact bundle. The artifact bundle includes preview metadata, mounted-file capture, diffs, review metadata, and lifecycle logs, but no `execution` object and no fake command entry.

## `validate-blueprint`

Validate a raw contained-runtime blueprint through WP Codebox instead of calling a backend tool directly.

```bash
npm run wp-codebox -- validate-blueprint \
  --blueprint ./playground-blueprint.json \
  --wp 7.0 \
  --artifacts ./artifacts \
  --json
```

`--blueprint` accepts inline JSON or a path to a contained-runtime blueprint JSON file. The command boots the runtime with that blueprint, captures the normal artifact bundle, and returns `wp-codebox/blueprint-validation/v1` with runtime and artifact paths. Use it in CI when the desired contract is "this blueprint boots and produces reviewable WP Codebox artifacts" rather than a recipe workflow.

## `recipe validate`

Validate a workspace recipe without launching a runtime.

```bash
npm run wp-codebox -- recipe validate \
  --recipe ./examples/recipes/simple-plugin.json \
  --json
```

Validation checks schema, source paths, extra plugin entrypoints, workspace seeds, supported workflow commands, JSON ability inputs, and command arguments.

Use `recipe validate` when you only need a pass/fail contract for authoring or CI. It does not resolve the execution plan beyond validation summaries.

## `recipe-run`

Run a repeatable recipe.

```bash
npm run wp-codebox -- recipe-run \
  --recipe ./examples/recipes/simple-plugin.json \
  --preview-hold-seconds 15m \
  --preview-port 4173 \
  --preview-public-url https://example-tunnel.test/ \
  --json
```

Recipes are JSON declarations for a sandbox setup plus workflow steps. They can mount existing directories, create disposable plugin/theme workspaces, activate extra plugins, allow-list selected secret environment variable names, and capture the output as artifacts. See [recipe contract](./recipe-contract.md) for the current recipe field names and assertion syntax.

Pass `--dry-run --json` to validate the same recipe and emit the resolved plan without booting Playground, creating temp workspaces, mounting files, executing commands, or writing artifacts:

```bash
npm run wp-codebox -- recipe-run \
  --recipe ./examples/recipes/simple-plugin.json \
  --dry-run \
  --json
```

Dry-run output uses `wp-codebox/recipe-run-dry-run/v1` and includes resolved mounts, planned workspaces, extra plugins, workflow steps with parsed and resolved command args, allowed secret environment variable names without values, and per-step policy status. Use `recipe-run` without `--dry-run` when you want the real Playground-backed execution and artifact bundle.

`inputs.extra_plugins` accepts existing local plugin directory paths and external HTTPS zip sources. Local paths keep the existing behavior: they are resolved relative to the recipe file and mounted read-only under `/wordpress/wp-content/plugins/<slug>`.

Set `loadAs` to `mu-plugin` for runtime substrate that should load as must-use infrastructure instead of appearing as a normal user-managed plugin. WP Codebox mounts those plugins under `/wordpress/wp-content/mu-plugins/wp-codebox-runtime/<slug>` and writes a `wp-codebox-runtime-loader.php` setup loader. Use this for sandbox/runtime plumbing such as agent runtimes, coding tools, and AI provider bridges. Leave user-visible site plugins as the default `plugin` load mode. Components and extra plugins may provide an explicit `pluginFile`; when omitted, WP Codebox resolves `<slug>/<slug>.php`, `<slug>/plugin.php`, then a top-level PHP file with a WordPress plugin header.

External sources are explicit and CI-safe. WP Codebox validates URL-shaped sources before Playground boots, but it downloads them only when `WP_CODEBOX_ALLOW_NETWORK_DOWNLOADS=1` is set. Supported first-slice forms are WordPress.org plugin zip URLs and generic HTTPS `.zip` URLs:

```json
{
  "inputs": {
    "extra_plugins": [
      {
        "source": "https://downloads.wordpress.org/plugin/bbpress.latest-stable.zip",
        "pluginFile": "bbpress/bbpress.php",
        "activate": false
      },
      {
        "source": "https://example.com/acme-helper.zip",
        "slug": "acme-helper",
        "pluginFile": "acme-helper/acme-helper.php"
      },
      {
        "source": "../caller-runtime-substrate",
        "slug": "caller-runtime-substrate",
        "pluginFile": "caller-runtime-substrate/caller-runtime-substrate.php",
        "activate": false,
        "loadAs": "mu-plugin"
      }
    ]
  }
}
```

WordPress.org plugin zip URLs infer the plugin slug from the zip filename. Generic HTTPS zip sources require `slug` so the sandbox mount target is deterministic. Dry-run plans and artifact provenance record the original source reference, resolved URL, source kind, and SHA-256 digest when a download occurs; temporary download paths are reported by category rather than as durable host paths. See [Source download retries and cache](#source-download-retries-and-cache) for transient failures and reuse.

`inputs.siteSeeds` supports bounded sandbox setup data before workflow steps run. Local `fixture` seeds import JSON objects with scoped `posts`, `terms`, `options`, anonymized `users`, media metadata, `activePlugins`, and `activeTheme`. Every record scope must be explicit through selectors and/or `maxRecords`; option scopes require a `names` allow-list; parent-site users are anonymized; media file bytes are not replayed.

The WordPress host ability also accepts `site_seeds` entries with `type: "parent_site"`. That path is opt-in: the host exports only the requested current-site scopes into a temporary JSON fixture, invokes `recipe-run`, then deletes the fixture. This is a bounded seed substrate, not a full migration engine. It does not replay full database state, comments, revisions, arbitrary meta, uploads, secrets, or source-site filesystem state.

Reprint remains a future backend candidate for full/essential parent-site snapshots. WP Codebox does not vendor or shell out to Reprint for bounded `siteSeeds` yet because Reprint is a site-scale migration engine, while this contract needs explicit per-scope limits and privacy defaults.

Mount entries may include opaque `metadata` that is preserved in runtime observations, artifact provenance, and captured mount files. Product-specific callers can use this to map sandbox paths back to source repositories without WP Codebox knowing about the caller's deployment environment:

```json
{
  "source": "/srv/site/wp-content/plugins/example",
  "target": "/wordpress/wp-content/plugins/example",
  "mode": "readwrite",
  "metadata": {
    "kind": "component",
    "slug": "example-plugin",
    "repo": "org/example-plugin",
    "default_branch": "main",
    "repo_root_relative_to_mount": ".",
    "editable": true
  }
}
```

Example recipes:

- `examples/recipes/simple-plugin.json`: mount and probe the fixture plugin.
- `examples/recipes/wp-cli.json`: prove WP-CLI commands mutate the same runtime observed by later steps.
- `examples/recipes/seeded-plugin-workspace.json`: create a disposable plugin scaffold, mutate it, and capture diffs.
- `examples/recipes/cookbook/multisite-network.json`: convert Playground to multisite, mount a plugin under test, seed two child sites, and emit network/site/admin URLs.
- `examples/recipes/cookbook/woocommerce-store.json`: realistic WooCommerce dependency shape with seeded store pages, products, customer, and order fixtures.
- `examples/recipes/cookbook/theme-block-editor.json`: realistic theme/block-editor smoke surface with a mounted theme, seeded block page, and frontend/editor/admin URLs.
- `examples/recipes/cookbook/seeded-content.json`: realistic fixture content shape with pages, posts, categories, tags, editor/author users, and preview/admin URLs.
- `examples/recipes/cookbook/bbpress-reply-editor.json`: realistic bbPress dependency shape with a seeded forum/topic and reply form.

Supported workspace seeds:

- `plugin_scaffold`: creates `<slug>.php` and `README.md`, mounted by default at `/wordpress/wp-content/plugins/<slug>`.
- `theme_scaffold`: creates `style.css`, `index.php`, and `README.md`, mounted by default at `/wordpress/wp-content/themes/<slug>`.
- `directory`: copies `seed.source` into a disposable workspace and requires an explicit sandbox `target`.

### Source download retries and cache

External zip downloads make up to four attempts. Network errors (including a connection lost while reading the body), HTTP 5xx, HTTP 429, and non-standard statuses of 600 or above are retried with exponential backoff starting at one second. A longer `Retry-After` is honored, and no single wait exceeds 30 seconds. Every attempt starts again from the original URL. Other 4xx responses, disallowed redirect hosts, size-limit violations, and `sha256` mismatches fail immediately. The final error reports the HTTP status or network error, the attempt count, and the host that served the last response, or the original host if there was no response.

| Variable | Default | Effect |
| --- | --- | --- |
| `WP_CODEBOX_SOURCE_CACHE_DIR` | unset | Directory for reusing downloaded source zips. When unset, no cache is read or written. |
| `WP_CODEBOX_SOURCE_RETRY_DELAY_MS` | `1000` | Backoff before the first retry, in milliseconds; it doubles after each further failure. |

Only sources that cannot change are cached: those pinned with `sha256`, and unpinned `https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>.zip` URLs. Unpinned `releases/latest` URLs, WordPress.org URLs, and other URLs are always downloaded. A release asset can be replaced under the same tag, so pin `sha256` for rolling tags.

The digest is checked on every cache read, and a corrupt entry is downloaded again. The allowed-host, size, and zip-safety checks apply to cached sources, and `WP_CODEBOX_ALLOW_NETWORK_DOWNLOADS` is still required. Writes are atomic, so concurrent processes can share the directory. WP Codebox does not evict entries; delete the directory to reclaim space.

## Bench Recipes

Run `wordpress.bench` from a recipe workflow to execute plugin `tests/bench/*.php` workloads in a disposable WP Codebox runtime and emit a normalized benchmark results envelope.

```bash
npm run wp-codebox -- recipe-run \
  --recipe ./examples/recipes/bench-plugin.json \
  --json
```

Each workload file returns a callable. The callable may return numeric metrics directly or a payload with `metrics` and `metadata` keys. The recipe output reports duration percentiles, custom metric aggregates, peak memory, runtime artifacts, and the parsed `benchResults` object in JSON output when a single `wordpress.bench` step runs. If earlier `wordpress.browser-probe` steps in the same recipe captured generic `performance` or `memory` artifacts, `wordpress.bench` promotes selected numeric browser values into each scenario's metrics using `browser_*` names, while the raw browser artifacts remain available under `files/browser/`.

Use `bench summarize` to extract a stable automation envelope from saved `recipe-run --json` output:

```bash
npm run wp-codebox -- bench summarize \
  --input ./artifacts/bench-plugin/recipe-run.json \
  --json
```

Use `artifacts bench-results` to extract benchmark results from an artifact bundle command log:

```bash
npm run wp-codebox -- artifacts bench-results \
  --bundle ./artifacts/bench-plugin \
  --json
```

See [benchmark contract](./benchmark-contract.md) for the generic benchmark contract, result shape, artifact/provenance expectations, and the boundary between WP Codebox responsibilities and caller-owned scoring or product semantics.

## Run Lifecycle

Recipe runs also write a registry entry under the run registry directory
(`artifacts/runs` by default, or `--run-registry <dir>`). Poll it with
`wp-codebox runs status --registry <dir> --run-id <id> --json`, inspect
artifacts with `wp-codebox runs artifacts --registry <dir> --run-id <id>
--json`, and request cancellation with `wp-codebox runs cancel --registry <dir>
--run-id <id> --reason <text> --json`. The returned record keeps the existing
flat `status` field and adds `lifecycle`, a concise machine contract for
orchestrators:

```json
{
  "status": "succeeded",
  "lifecycle": {
    "schema": "wp-codebox/run-lifecycle/v1",
    "phase": "terminal",
    "terminal": true,
    "cancellable": false,
    "cancelRequested": false,
    "successful": true,
    "failed": false,
    "cancelled": false,
    "outcome": "succeeded",
    "cleanup": {
      "status": "succeeded",
      "attempts": 1
    }
  }
}
```

Orchestrators should use `lifecycle.terminal`, `lifecycle.outcome`, and
`lifecycle.cleanup.status` instead of scraping human logs. Timeout and signal
interruptions settle as `timed_out` and `cancelled` outcomes respectively.
Cancellation requests are idempotent: repeated `runs cancel` calls preserve the
first `lifecycle.cancellation.requestedAt`/`reason`, and active recipe runs
observe the request through the registry before settling as `cancelled`.

## `video render`

Render a local `browser-actions` recording captured with `capture=steps,video`.
The command reads `files/browser/action-summary.json` and `files/browser/steps.jsonl`
from the recording's artifact directory. Install `ffmpeg` with `libx264` on
`PATH`; rendering does not start a runtime or browser.

```bash
wp-codebox video render --artifacts ./run-artifacts --output ./demo.mp4 \
  --trim-loads --load-keep-ms 600 --click-lead-ms 850 \
  --output-size 1080x1920 --fps 30 --max-seconds 60 \
  --cover-marker ready --stills
```

Alternatively, use `--summary <file> --steps <file>` for any summary with a
`video` object containing `path`, `durationMs`, and `markers` (each named marker
has `name` and `endMs`). A relative `video.path` resolves against the summary's
directory unless `--artifact-root <dir>` is given. For a browser-session close
summary saved elsewhere, pass the session's artifact directory as `--artifact-root`.

- `--trim-loads` removes the recorder lead-in and compresses page-load waits.
  `--load-keep-ms` defaults to 600; `--click-lead-ms` protects navigating clicks
  and defaults to the summary's presentation movement plus click feedback if
  provided, or 250 ms otherwise. Both settings require `--trim-loads`.
- `--output-size WxH` scales to positive even dimensions; `--fps N` changes the
  frame rate independently. The output is a silent yuv420p H.264 faststart MP4.
- `--max-seconds N` fails before encoding if the trimmed timeline exceeds the limit.
- `--cover-marker NAME` writes `<output-stem>-cover.png` and fails if the marker
  is missing. `--stills` writes `<output-stem>-marker-N.png` for each named marker
  in order, including the cover marker if requested. Frames are drawn from the
  rendered video, 700 ms after the marker ends on the source timeline (mapped
  through the cuts), falling back to the final frame when needed.

Stdout is always a `wp-codebox/video-render/v1` JSON object on success (`--json`
is optional). It includes the absolute MP4 `path`, `sourceDurationMs`, the
calculated trimmed `durationMs` (encoded duration can differ due to frame timing),
`cuts` as source `[startMs, endMs]` pairs, a `cover` object or `null`, and a
`stills` array. Each image entry gives its `marker`, absolute `path`, and
requested `timeMs` on the trimmed timeline. Existing output files at those
paths are replaced.

## `video compose`

Turn a local `browser-session take` or `close` recording captured with
`--capture video` into a silent, review-ready video. Install Playwright Chromium
(`npx playwright install chromium`) and ffmpeg with `libx264` on `PATH` (or set
`FFMPEG_PATH`). No WordPress runtime is needed for composition.

```bash
wp-codebox video compose --artifacts ./take-artifacts --spec ./edit.json --out ./review
# Or pass the recording and its timeline explicitly:
wp-codebox video compose --video ./video.webm --timeline ./video-timeline.json \
  --spec ./edit.json --out ./review --json
# Brand motion cards with a logo:
wp-codebox video compose --artifacts ./take-artifacts --spec ./edit.json --out ./review --logo ./logo.svg
```

`--artifacts` accepts the directory containing `video-timeline.json` and
`video.mp4` or `video.webm`, or its parent if the files are in `browser-session/`.
MP4 is preferred if both formats are present. The timeline must be the recording's
`wp-codebox/browser-session-video-timeline/v1` artifact.

Example `edit.json`:

```json
{
  "schema": "wp-codebox/video-compose-spec/v1",
  "output": { "aspect": "16:9", "width": 1920, "fps": 30 },
  "theme": { "background": "#0b0b0f", "accent": "#3858e9", "text": "#ffffff", "font": "sans", "title_font": "serif", "title_weight": "regular" },
  "frame": { "style": "browser", "url": "wordpress.com/pricing", "padding": 64, "radius": 16, "shadow": true },
  "intro": { "title": "Pick the plan that fits", "subtitle": "A quick tour", "duration_ms": 2200 },
  "scenes": [
    { "from": { "step": 2 }, "to": { "step": 5 }, "caption": "Compare plans side by side", "zoom": { "to": "pointer", "scale": 1.6 }, "speed": 1 }
  ],
  "idle": { "speedup": 3, "min_gap_ms": 700, "max_gap_ms": 1200 },
  "transitions": "smooth",
  "music": { "mood": "upbeat", "energy": ["build"] }
}
```

- `output` is required. Use `16:9`, `9:16`, `1:1`, `4:5`, or `source`, an even
  width from 480 to 3840, and 30 or 60 fps. Height is rounded to the nearest
  even pixel. Output must fit within 3840×2160 and 8,294,400 pixels. The page
  fits inside the canvas without stretching; for portrait videos, record a
  tall viewport to minimize letterboxing.
- `theme` is optional; colors are `#rrggbb` and `font` is `sans`, `serif`, or
  `mono` (bundled Inter, Source Serif 4, or JetBrains Mono). Card titles use
  `title_font` (same choices, default `font`) at `title_weight` `bold`
  (default) or `regular`, so a brand can pair a regular display serif with a
  sans body. `frame.style` can
  be `none` (default), `plain`, or `browser`. Padding is 0–512 px and radius
  is 0–128 px; the frame must leave room for the page. `frame.url` is display
  text only, at most 80 characters, shown for the whole video. `frame.host`
  (at most 80 characters, instead of `url`) makes the browser address bar
  follow the recording: it shows the host plus the path of the page on screen,
  from the timeline's `navigations`, without query, fragment or trailing slash.
  A scene shows at most 8 addresses; later changes in it keep the last one,
  with a warning. `shadow` is a boolean.
- `intro` and `outro` are optional cards with a title (up to 60 characters), an
  optional subtitle (up to 120), `duration_ms` from 800 to 6000, and an
  optional `template`:
  - `title` (default): a still title card that fades in and out.
  - `kinetic`: an accent bar draws in, the title rises word by word, then the
    subtitle follows.
  - `prompt`: the subtitle is an eyebrow over a prompt box that types the title
    (up to 140 characters here) and then pops and presses a send button. Allow
    roughly 45 ms per character plus 1.2 s; long prompts type faster to fit.
  - `end`: the logo scales in, then the title, then the subtitle as an
    accent call-to-action pill.

  `kinetic`, `prompt`, and `end` are motion templates: fixed compose code sets
  every element's state for each output frame and Chromium renders the frames,
  so the spec still supplies only text, colors, and timing. An intro motion
  card fades its copy out over its last 280 ms, then cuts to the page.
  `--logo <file>` (PNG or SVG, at most 512 KB) adds a brand mark to the corner
  of `kinetic` and `prompt` cards and a large logo to `end` cards. The logo is
  shown as an image, so SVG scripts and external references never run or load.
- Omit `scenes` for the entire recording, or provide 1–40 scenes in playback
  order. Both endpoints accept `{ "ms": 1200 }` in source time or a zero-based
  `{ "step": 2 }` into `timeline.steps`. A starting step contributes its start
  time; an ending step contributes its end time. Each scene can have a caption
  (up to 140 characters), a playback speed from 0.5 to 4, and a zoom with scale
  from 1 to 3. Use `"pointer"` to focus on the first recorded pointer in that
  scene (or skip with a warning if there isn't one), `{ "x": 200, "y": 100 }`
  in source video pixels to focus at the scene midpoint in smooth mode, or
  `"follow"` to hold the zoom for the whole scene and pan to each recorded
  pointer in turn: the camera eases in over the first 600 ms, then reaches each
  action as it starts, panning for up to 700 ms. A scene follows at most 60
  actions; later ones keep the camera where it is, with a warning.
- `idle` optionally multiplies the scene speed by `speedup` (1–8) during gaps
  between running steps of at least `min_gap_ms`. A `waitFor` step counts as a
  gap: the page is loading or working, not acting. `max_gap_ms` (100–60000,
  optional) speeds a long gap up further, so a spinner or a build lasts at most
  that long on screen. `transitions` defaults to
  `smooth`: eased zoom and captions, and up to 300 ms of scene overlap for a
  crossfade. `cut` disables crossfades and uses a static crop for zoom scenes.
  Final duration is limited to 180 seconds.
- `music` optionally scores the video with an original track synthesized from
  data, so there is no licensing and no audio file. `mood` (`upbeat`, `calm`,
  or `cinematic`) is required and picks the instruments plus a default key,
  mode, tempo, and progression. `key` (`C`, `C#`, `D`, `Eb`, `E`, `F`, `F#`,
  `G`, `Ab`, `A`, `Bb`, `B`), `mode` (`major` or `minor`), `tempo` (60–140
  BPM), and `progression` (1–8 Roman numerals from `I` to `VII`, upper or lower
  case, each chord diatonic to the key and mode) override those defaults.
  `energy` lists `calm`, `build`, or `full` for each scene in order; scenes
  past the list, or all of them without it, rise across the cut. The music
  follows the cut: a pad swells under the intro, the tempo shifts by up to 10%
  so the first scene and the outro start on bar lines, and the outro resolves
  to the home chord. `sfx` (default `true`) adds a whoosh into each scene and
  the outro, a chime on the outro, and a soft tick on each recorded pointer
  action. The same spec and timeline always give the same audio.

The spec is strict JSON, at most 64 KiB. Unknown fields are errors; text is
rendered literally and cannot supply markup, files, or network resources.

The output directory gets `composed.mp4` (H.264 yuv420p, faststart; silent
unless `music` adds a 48 kHz stereo AAC track at -16 LUFS),
`composed-timeline.json` (`wp-codebox/video-compose-timeline/v1`), and
`storyboard.png` (one frame per card and scene, in playback order). The timeline
lists source and output ranges, caption and card ranges (each card with its
`template`), crossfade overlap
when present, and, with `frame.host`, each scene's `addresses` with the output
time each one appears, and with `music` its `mood`, `key`, `mode`, and fitted
`bpm`. Output ranges are frame-aligned and end-exclusive. Existing files
with these output names are replaced; review the storyboard and video before
posting. Stdout is JSON with `path`, `size_bytes`, `sha256`, `width`, `height`,
`duration_ms`, `scenes` (count), `music` when scored, and `warnings`, even
without `--json`.

The Playground service also exposes `composeVideo(options)` for callers that
want to compose recordings without invoking the CLI.

## `browser-session`

An interactive browser session keeps one Chromium context open against a site
target across calls, so an agent or operator can act, look, and act again
instead of replaying a whole `wordpress.browser-actions` script each time.

```bash
wp-codebox browser-session open --playground --url / --registry ./artifacts/runs --session-id demo --json
wp-codebox browser-session open --site-url http://127.0.0.1:8881 --arg auth=wordpress-login --arg login-user=admin --arg login-password-env=WP_PASSWORD --registry ./artifacts/runs --session-id demo --json
wp-codebox browser-session act --registry ./artifacts/runs --session-id demo --steps-json '[{"kind":"click","text":"Sample Page"}]' --screenshot --json
wp-codebox browser-session act --registry ./artifacts/runs --session-id demo --steps-json '[{"kind":"back"}]' --json
wp-codebox browser-session observe --registry ./artifacts/runs --session-id demo --json
wp-codebox browser-session close --registry ./artifacts/runs --session-id demo --json
```

- **Targets.** `--site-url <url>` drives an existing site (the
  `BrowserSiteTarget` used by `site-url=` in browser commands). `--playground`
  boots a disposable local Playground (`--wp`, `--php`, `--blueprint <file>`)
  with runtime network denied, and tears it down when the session closes.
- **Context.** Auth (`auth=wordpress-admin` on Playground, `auth=wordpress-login`,
  or `storage-state=`), browser environment (`viewport`, `device`, `locale`,
  and the rest), and the `navigate-host`/`allow-host`/`route-host`/`block-host`/`network-policy`
  policy are passed with repeatable `--arg key=value` and applied once at open.
  Cookies, storage, and history persist across acts.
- **Lifecycle.** `open` starts a detached session owner and returns once the
  session is open. The owner listens on loopback only; its control token is kept
  in the owner-readable record `<registry>/browser-sessions/<id>.json` and is never
  printed. The session closes on `close`, after `--idle-ttl` without an act
  (default 5m), or at `--max-lifetime` (default 30m), whichever is first.
  `status` reports `open`, `closed` (with the close reason), or `failed`.
- **`act`.** Runs at most 10 steps from the `wordpress.browser-actions`
  vocabulary in the current page and returns a
  `wp-codebox/browser-session-observation/v1` observation: `url`, site-relative
  `path`, document `status`, `title`, bounded visible `text`, heading `outline`,
  `interactive` links/buttons/fields, per-step results, `console_errors`,
  `page_errors`, `failed_requests`, `fulfilled_requests`, and with
  `--screenshot` a PNG artifact path.
  `observe` returns the same observation without acting. Each list holds at
  most 50 entries per act, up to 10 of them from since the last call, such as
  a request that failed after an act returned. A request the session's request rules blocked
  carries `request_rule` (the id of the rule), and a request a block pattern
  aborted carries `blocked_pattern`. Neither is ever the entry dropped: once
  `failed_requests` is full, either kind replaces the oldest entry that was
  not blocked.
- **Policy gates.** All steps are validated before any runs, so a refused act
  changes nothing and exits 1 with diagnostic code `browser-session-step-refused`.
  - Read verbs (`navigate`, `back`, `forward`, `reload`, `waitFor`, `expect`, `inspect`,
    `screenshot`) are always allowed.
  - Interactive verbs (`click`, `hover`, `press`, `scroll`, `annotate`) are
    allowed unless the session was opened with `--read-only`.
  - Input verbs (`fill`, `type`, `select`) need `--allow-input` or
    `--allow-mutation`, and are refused on a `--read-only` session. Typing is
    client-side: with `--allow-input` alone the network stays read-only, so a
    filled form can be submitted but its POST never leaves the browser. GET
    forms and client-side routing (search boxes, multi-step wizards that fetch
    with GET) still work.
  - Mutation verbs (`drag`) and non-GET/HEAD requests need `--allow-mutation`,
    on Playground and existing sites alike. Without it the browser aborts every
    non-GET/HEAD request, so a clicked submit button cannot write.
  - `evaluate` needs `--allow-evaluate` and, when a runtime policy is present,
    the separate `wordpress.browser-actions.evaluate` grant.
  - `navigate` targets and top-level navigations outside the session's
    navigation scope are refused; declare extra hosts at open with `--arg navigate-host=`
    or extend the live scope with `act --navigate-host`.
  - `apiRequest` is read-only and allowed by default, including on
    `--read-only` sessions; `--deny-api-request` refuses it (`requires:
    "allow-api-request"`). Its host must be the site's own host or declared
    in the session's live allow or navigation host lists; `network-policy=allow`
    does not widen this, routed hosts are not supported, and anything else is
    refused with `requires: "api-request-host"`. See
    [Reading APIs through the session](#reading-apis-through-the-session).
  - `blockRequests` and `unblockRequests`, and `block` on `navigate`, need no
    grant because they only abort requests. See
    [Blocking requests](#blocking-requests).
  - `capture`, `assertObservation`, and `callTool` are not session verbs; use
    `wordpress.browser-actions` for them.
- **`apiRequest`.** Issues a read-only GET or HEAD request with the
  session's cookies and returns the response as step output. See
  [Reading APIs through the session](#reading-apis-through-the-session).
- **Adding hosts mid-session.** `act` and `observe` accept repeatable
  `--navigate-host <host>` (top-level navigation) and `--allow-host <host>`
  (network access for resources in `network-policy=block` mode). Use one exact
  hostname per flag, with no wildcard, IP address, port, scheme, or path. At
  most 16 new entries may be added per act and 64 over the session lifetime,
  across both lists. Repeats in the same list are free; adding a host to both
  lists counts twice. Invalid or over-limit acts are refused before any steps
  run or hosts are added. Accepted additions persist for the rest of the
  session and do not change mutation grants, read-only method blocking, or
  request rules. See [Browser session scope](browser-session.md).
- **Request rules.** `--request-rules <rules.json>` adds per-request write
  decisions. See [Browser request rules](#browser-request-rules).
- **Evidence.** `close` (and idle or lifetime expiry) writes to
  `<artifacts>/browser-session/`: `summary.json`; `ledger.json`
  (`wp-codebox/browser-session-ledger/v1`, every act including refused ones);
  `steps.json`, the executed steps (starting with the open navigation) as an
  array you can replay with `wordpress.browser-actions steps-json=@steps.json`; `network-policy.json` (read-only flag,
  live `navigate_hosts` and `allow_hosts`, host additions with their act sequence,
  blocked methods, blocked navigations, request-rule decisions, per-pattern
  `blocked_patterns` counts, and the preview network-policy counters); and `screenshots/observation-NNN.png`. With request
  rules, the close result also has `request_rules`, which counts allowed and
  blocked requests per rule id.

### Reading page state with evaluate

Open the session with `--allow-evaluate` to run steps like
`{"kind":"evaluate","expression":"document.title","as":"title"}`. The `act`
JSON returns `{ as?, result, bytes, truncated }` under the step's `output`,
even without an `assert`. Return a JSON-serializable value (`undefined`
becomes `null`). The optional `as` label must be non-blank and at most 100
characters. `bytes` counts the full UTF-8 JSON serialization. If it exceeds `maxResultBytes` (default 65536,
allowed range 1–1048576), `result` is a UTF-8-safe prefix of the JSON text
and `truncated` is `true`. The output is also saved in the session ledger,
so avoid returning secrets. An optional `assert` still compares the full
value and fails the step on a mismatch.

### Checking what covers an element

`inspect` takes an element target, like `expect`, and needs no grant: it runs
fixed code that only reads.

```json
{ "kind": "inspect", "role": "dialog", "name": "Add reaction" }
```

The step's `output` has the element's `rect`, the share `in_viewport`, and the
`opacity` it is painted at, ancestors included. `hit_test.covered` is the share of
it that a pointer would meet something else on, and `hit_test.by` names what, largest
first. `stacking` lists the ancestors that affect painting order, and `styles` a few
computed ones. Elements with `pointer-events: none` are never met, so an overlay
with that style is not reported.

Screenshots from `act` and `observe` wait up to 3 seconds for the page to stop
moving: no finite animation running, and two frames the same. Otherwise a menu
caught as it fades in looks covered by what is behind it. `screenshot.settled` is
`false` for a page that never stopped.

### Reading APIs through the session

An `apiRequest` step reads an API response with the session's logged-in
cookies without running page JavaScript, so diagnosing a failing request does
not need `--allow-evaluate`:

```json
{ "kind": "apiRequest", "url": "https://public-api.wordpress.com/rest/v1.1/sites/example.wordpress.com?http_envelope=1", "method": "GET", "maxBodyBytes": 65536, "as": "site-lookup" }
```

- `url` is absolute or site-relative (resolved against the current page).
  `method` is `GET` (default) or `HEAD`; any other method fails validation.
  `maxBodyBytes` defaults to 65536 and is at most 1048576. `as` is an optional
  label echoed on the output.
- The request runs in Node through the browser context's request API
  (`page.request`): it uses and updates the context's cookies, does not touch
  the page, and is not subject to browser route handlers or request rules.
  Redirects are not followed; a 3xx response is returned with its redacted
  `location` header.
- The act observation's step result carries `output`:

  ```json
  {
    "as": "site-lookup",
    "method": "GET",
    "url": "https://public-api.wordpress.com/rest/v1.1/sites/example.wordpress.com?http_envelope=[redacted]",
    "status": 200,
    "statusText": "OK",
    "ok": true,
    "headers": { "content-type": "application/json" },
    "body": { "code": 404, "headers": [], "body": { "error": "unknown_blog", "message": "Unknown blog" } },
    "bodyEncoding": "json",
    "bodyBytes": 118,
    "bodyTruncated": false,
    "envelopeStatus": 404,
    "durationMs": 84
  }
  ```

  `ok` reflects the HTTP status. When the URL has `http_envelope=1` and the
  body is a WordPress.com `{ code, headers, body }` envelope, `envelopeStatus`
  is the inner `code`. Inner envelope headers are filtered to the same allowlist
  as the response headers.
- `headers` keeps only an allowlist (`age`, `allow`, `cache-control`,
  `content-encoding`, `content-language`, `content-length`, `content-type`,
  `date`, `etag`, `expires`, `last-modified`, `link`, `location`, `retry-after`,
  `vary`, `x-wp-total`, `x-wp-totalpages`). `Set-Cookie`, `Authorization`, and every
  other header are dropped.
- JSON bodies are parsed and keys that look like secrets (`token`, `nonce`,
  `password`, `secret`, `cookie`, `authorization`, `credential`, `key`,
  `*_key`, `*Key`) are replaced with `[redacted]`. String values go through
  the standard redaction. A body whose redacted JSON exceeds `maxBodyBytes` is
  returned as truncated JSON text (`bodyEncoding: "text"`, `bodyTruncated:
  true`). Text bodies are redacted, then truncated. HEAD, empty, and binary
  bodies return `body: null` with `bodyEncoding: "none"`.
- With `--capture network`, each `apiRequest` is also written to
  `network.jsonl` as a `response` record with `resourceType: "apiRequest"` and
  an `apiRequest` object (`as`, `envelopeStatus`, `bodyTruncated`). The ledger
  keeps the same redacted step output.
- `apiRequest` is only available in browser sessions. `wordpress.browser-actions`
  scripts that use it fail at that step.

### Capturing session diagnostics

`open --capture network,performance,cpu-profile` opts into diagnostics across a
multi-step session. `--capture` accepts `video`, `network`, `performance`,
`cpu-profile`, `initiators`, and `php-profile` as a comma-separated list or as repeated flags.
All are off by default.

- `network` writes `network.jsonl` and the HAR 1.2-shaped `waterfall.json` for
  the browser context, from startup navigation through close. In-flight entries
  are marked as pending. URLs and diagnostics use the browser probe's redaction;
  request bodies, cookies, and authorization headers are not recorded.
- `performance` writes `performance.json` with a browser-probe checkpoint at
  close, including CDP metrics and the primary page's current document resource
  and long-task summaries.
- `cpu-profile` samples the primary page at 5 ms intervals and writes
  `cpu-profile.cpuprofile` and `cpu-profile-summary.json`. Recording stops at
  close or after 30 minutes (or a shorter session lifetime). Profiles over
  16 MiB are not published and produce a close error entry.

- `initiators` records which JavaScript started requests across session pages,
  including popups. It can be used alone; combine it with `network` to add an
  `initiator` stack to matching `network.jsonl` records. Consecutive frames from
  the same resolved module (or the same script URL for unresolved frames) are
  collapsed before the 24-frame cap. Each frame keeps the first frame's
  `function`, `url` (no query or fragment), one-based `line` and `column`, and
  optional `module`. Collapsed runs have a `frames` count and keep an `async`
  boundary description if any frame in the run had one. Capture follows inline
  async parents when available. Module names are best-effort guesses from the closest preceding named webpack
  factory in the script, not source-map locations. Requests are matched in FIFO
  order by page, method, and URL. Early popup requests, redirects, service-worker
  requests, and requests without a script stack may have no attribution.

- `php-profile` shows what a local WordPress site spent each request on. See
  [Profiling PHP](#profiling-php).

With `network`, `performance`, `initiators`, or `php-profile`, an act observation includes `timing` with
`act_duration_ms`, `request_count`, `transfer_bytes`, and `slowest_requests`
(up to five, with query strings omitted). The count includes requests started
within the act; byte totals and slowest requests reflect completions observed
within that window. With `initiators`, slow requests also show an initiator
label when available. By default, it is the first non-`node_modules` module and
function, or the first frame's `url:line` if no application module was resolved.

Sessions keep the browser's HTTP cache on, so repeat loads are timed as they are in
a normal browser. Files reused without a request are not logged or counted.

At `open`, pass `--initiator-ignore <pattern>` to skip transport frames when
choosing the label. The flag is repeatable and accepts comma-separated,
case-sensitive substrings matched against the module name or, for unresolved
frames, the script URL. If every application module is ignored, the label falls
back to the default rule. When no application module was resolved, the URL
fallback skips a matching first location if another unresolved location is
available. `status` reports the session's patterns as
`info.initiator_ignore` in JSON output. For example, on WordPress.com,
`--initiator-ignore wpcom-proxy-request,data-stores/src/wpcom-request,lib/wp/,wpcom.js/`
can turn a `wpcom-proxy-request` label into
`../packages/data-stores/src/plans/queries/use-plans.ts queryFn`.

`duplicate_requests` groups repeated method/host/path combinations without query
strings and shows start counts, total observed duration, and up to five distinct
initiator labels with counts (`null` means unattributed). It lists at most ten
endpoint groups, sorted by count and then total duration.

`initiators` also writes `request-initiators.json` (`files.request_initiators`)
with up to 200 session-wide `endpoints`, sorted by count and then total duration.
Each includes the count, total and max duration, and up to five initiators grouped
by label, with counts and up to three example stacks each. Each initiator entry
(from its first example stack) and each slow request with initiator capture
enabled also reports `caller_chain`: the first four distinct non-`node_modules`
modules joined by ` > `, including modules skipped for the label. This is an
empty string if no application modules were resolved. Capture is limited to the
first 20,000 requests; large scripts or exhausted source-cache budgets can leave frames
without a module. The close result lists the artifacts written under `files`,
and `status` reports the same paths after close.

### Debugging failed requests from the network log

Every network record carries an allowlisted `responseHeaders` object when the
response sent any of `x-ac`, `server-timing`, `x-request-id`,
`x-wpcom-request-id` (and any other `x-*-request-id`), `cf-ray`, `x-cache`,
`age`, or `via`, so a request can be matched to server and edge logs. Header
names are lowercased and values are capped at 512 characters. Cookie,
`Set-Cookie`, and authorization headers are never recorded. This applies to
every browser network capture, not only sessions.

With `--capture network`, two opt-in flags at `open` add response bodies:

- `--capture-failed-bodies` records a body preview for `xhr`, `fetch`, and
  `document` responses with status 400 or higher. A WordPress.com API request
  whose URL has `http_envelope=1` answers HTTP 200 with a JSON
  `{ code, headers, body }` wrapper; the session reads those bodies, records
  the wrapped status as `envelopeStatus`, and treats `envelopeStatus >= 400` as
  a failure (the record's `status` stays 200).
- `--capture-body-url <pattern>` (repeatable) records the body of any matching
  response regardless of status. A pattern is a glob where `*` matches any run
  of characters (`*/rest/v1.1/sites/*`), a plain substring when it has no `*`,
  or `/regex/flags`. Patterns match the full request URL, including its query.

Only text-like content types (HTML, JSON, JavaScript, text, XML) are captured.
A captured record has `responseTextPreview` (redacted, at most 4,096
characters), `responseTextSha256` (of the whole redacted body), and
`responseTextTruncated`. A session stops capturing after 256 KiB of previews;
later qualifying records carry `responseTextOmitted: "budget"` instead. JSON
bodies are redacted by key: values under keys that contain `token`, `nonce`,
`passw`, `secret`, `cookie`, `authorization`, `credential`, or `session`, or that
end in `key`, become `[redacted]`, as does the `value` of a `{ name, value }`
header pair named like a cookie or auth header. All other strings, and non-JSON
bodies, go through the shared string redaction (URL query values, bearer
tokens, and `key=value` secrets). Document 5xx previews are recorded as before,
with or without these flags.

Records also carry `seq`, a per-session sequence number that increases in
completion order. `browser-session network` reads the log while the session is
still open:

```bash
wp-codebox browser-session open --site-url https://wordpress.com --arg storage-state=state.json \
  --capture network --capture-failed-bodies --capture-body-url '*/rest/v1.1/sites/*' \
  --registry ./artifacts/runs --session-id launch --json
wp-codebox browser-session network --registry ./artifacts/runs --session-id launch --failed-only --json
wp-codebox browser-session network --registry ./artifacts/runs --session-id launch --since 42 --url-contains /sites/ --json
```

It returns a `wp-codebox/browser-session-network/v1` object:
`session_id`, `status` (`open` or `closed`), `since`, `records` (network records
with `seq` greater than `since`), `next_seq` (pass it as the next `--since`),
`latest_seq` (the highest `seq` recorded so far), and `truncated` (more matching
records remain after `next_seq`). `--url-contains` matches the redacted URL,
`--failed-only` keeps request failures, status 400 or higher, and
`envelopeStatus` 400 or higher, and `--limit` caps the page (default 200, at
most 1,000). Records appear once their response finishes; in-flight requests
are written to `network.jsonl` as pending at close, as before. After close the
command reads `network.jsonl` with the same filters. Without `--capture network`
it exits 1 with diagnostic code `browser-session-network-not-captured`. When the
session captures the network, `open` also returns a `networkCommand`.

### Recording a session

Pass `--capture video` at `open` to record the primary page, including the time
between CLI calls. Sessions without this flag do not record or produce video
artifacts. `--cursor` requires video capture and adds a gliding arrow and click
ring to the recording, not to screenshot PNGs or observation snapshots.
`--arg viewport=WxH` accepts 200–3840 pixels per side and
`--arg device-scale-factor=N` accepts 1–3. `--video-size <WxH>` overrides the
recording size, which defaults to the viewport size. Sizes above 8,294,400
pixels are scaled down proportionally. Chromium's screencast is in CSS pixels:
Playwright can downscale or pad the captured image, but a larger recording size
or higher device scale factor does not sharpen the video. Device scale factor
still applies to rendering and screenshots.

Use `{"kind":"pause","durationMs":1500}` for a timed hold, even in read-only
sessions. `pause` accepts integer milliseconds from 0 to 10000 and is also
available in `wordpress.browser-actions`. For `scroll`, the same time range
applies to element-targeted and position/relative scrolls; zero jumps instantly.

`--video-max-duration <dur>` (default `5m`) and `--video-max-bytes <bytes>`
(default `52428800`, 50 MiB) stop the recorder without closing the session or
resetting the page. The owner monitors the staged recording, then trims any
encoder overrun to a playable WebM within the configured limits. Steps executed
while recording have `videoOffsetMs: { startMs, endMs }` relative to recording
start. A step's `marker` label, or a named screenshot, adds a marker to the
video timeline. Marker indices count executed steps across acts, starting at
zero. Markers outside the finalized recording are omitted; those that straddle
its end are clipped.

`close --json` and `browser-session/summary.json` include a `video` object with
`path` (relative to the artifacts root, normally `browser-session/video.webm`),
`durationMs`, `width`, `height`, `markers` (`index`, `kind`, `name`, `startMs`,
`endMs`), `media_type`, `viewport`, `device_scale_factor`, `size_bytes`,
`sha256`, and `truncated`. WebM is the default. Use `--video-format mp4` for a
faststart H.264 MP4. This needs ffmpeg with `libx264` (`FFMPEG_PATH` or PATH);
if encoding fails, the encoder is missing, or the output exceeds the byte
limit, close keeps the WebM and reports `format_fallback.requested` and `reason`.
`status --json` exposes the same result under `close` after the owner closes
the session. A failed or empty recording reports `video.error` instead of a
file reference, and the `close` command exits nonzero.

`files.video_timeline` points to `video-timeline.json`. It lists up to 1,000
executed steps, not just markers, with zero-based indices within each act
(act 0 is the opening navigation), pass/fail status and offsets into the
published video. Steps after recording ended are pinned to the video end.
Click, hover and fill entries may include CSS and video pixel coordinates.
The timeline also includes site-relative navigation timestamps when available.

### Record a clean take

```bash
wp-codebox browser-session steps --session-id demo --registry ./artifacts/runs --json > replay.json
jq '.replay_steps' replay.json > steps.json
wp-codebox browser-session take --site-url http://127.0.0.1:4567 \
  --capture video --cursor --steps-file steps.json --json
```

`steps` returns the open session's successful replay steps, including its open
navigation. Replay data can contain form values; handle it as sensitive.
`take` accepts the same open flags, requires video capture, and runs the JSON
array in-process without waiting for another CLI call. It applies session
policy and grants per step (no `evaluate` steps), in chunks of up to 10 steps,
with a total limit of 200. Step-scoped and navigation request blocks end at
chunk boundaries, just as they do at the end of an act. It stops at the first
failure and still finalizes the video. The normal close result includes `take`
with the requested step count, number passed, and on step failure, the
zero-based `failed_step_index` and an `error`. Hosts can use
`runBrowserSessionTake` or `runPlaygroundBrowserSessionTake` directly.

### Building a tool for an agent

`browser-session describe --json` prints everything a session can do: each step
with its fields and what it needs, a JSON Schema of every field, and the options
`open` takes. Build an agent's tool from it, and a new step or option reaches the
tool with the next release instead of needing a change of its own.

```bash
wp-codebox browser-session describe --json
wp-codebox browser-session open --site-url http://localhost:8881 \
  --options-json '{"viewport":{"width":390,"height":844},"mobile":true,"record":true}' --json
```

- `--options-json` takes what an agent chose, as it is. An option that isn't in
  the list, or a value its schema doesn't allow, is refused by name.
- Grants, hosts and paths are not options: they are the host's to set, with
  flags. An option with `needs: "site-files"` also needs `--php-profile-dir`, so
  leave it out for a site on another machine.
- A step's `class` says which grant it needs: `input` steps need `--allow-input`,
  `mutation` steps `--allow-mutation`, and `evaluate` `--allow-evaluate`.

### Local HTTPS sites

A local site's certificate is often signed by an authority this machine does not
trust. Name the certificate the site serves, and the session accepts it:

```bash
wp-codebox browser-session open --site-url https://mysite.wp.local \
  --site-certificate /path/to/mysite.wp.local.crt --json
```

Only that certificate is accepted, by its public key. A page that loads something
from another host with a bad certificate still fails, as it would for a visitor.
An `apiRequest` step does not use the browser's connection, so it still refuses
the site's own certificate.

### Profiling PHP

`--capture php-profile` names the plugin, theme, hook callback, REST endpoint, or
dynamic block behind a slow request. The site's files must be on this machine and
writable:

```bash
wp-codebox browser-session open --site-url http://localhost:8881 \
  --capture network,php-profile \
  --php-profile-dir /path/to/site/wp-content/mu-plugins --json
```

- `--php-profile-dir` is an absolute must-use plugins directory, repeatable. Its
  last segment may be `*` to cover every directory in a parent. Directories are
  checked for throughout the session, so it can profile a site it creates.
- The session writes `0-wp-codebox-php-profile.php` and a
  `wp-codebox-php-profile/` data directory there, and removes both at close. If the
  session is killed, the plugin stops working shortly after the session's maximum
  lifetime, and a later session replaces it.
- `php-profile.json` (`files.php_profile`) has up to 500 requests (the slowest, when
  there are more). Each has its total time, peak memory, query count and time, up to
  25 `sources` (`plugin:<slug>`, `theme:<slug>`, `core`, ...), 25 `callbacks`,
  15 grouped `queries`, and 20 outgoing `http` requests. `self_ms` excludes nested
  callbacks. SQL literals are replaced with `?`, and URLs have no query string.
- A request's `id` is its `x-wp-codebox-request-id` response header, which `network`
  records keep. Requests that no page made, such as WP-Cron, have no network record.
- In an act's `timing`, each slow request has a `php` summary with its totals and
  top three sources and callbacks.

Read the numbers with these limits in mind:

- Profiling slows requests down. Measure page speed in a session without it.
- Time goes to the innermost callback. Core code that a plugin calls directly counts
  as the plugin's; core's own callbacks count as core's even when a plugin triggered
  them. Shortcodes count toward the callback that runs them. `unattributed_ms` is
  time outside every callback, and `boot_ms` is time before must-use plugins load.
- Callbacks that take a parameter by reference are not timed (`skipped_callbacks`).
  Others are wrapped in a closure, so code that inspects callbacks in `$wp_filter`
  sees the closure. `remove_action()` and `has_action()` work as usual.
- WP-CLI commands are not profiled.

### Managed local app servers

On Unix, use `--serve-command` to have the detached owner start an app before
opening Chromium and keep it running across CLI calls:

```bash
wp-codebox browser-session open --site-url http://127.0.0.1:4567 \
  --serve-command '["studio","ui","--no-open","--port","4567"]' \
  --serve-ready-url http://127.0.0.1:4567/ --json
```

- The command is a JSON array of strings (`[executable, ...args]`) and is never
  passed to a shell. `--serve-cwd <dir>` sets its working directory (the caller's
  directory by default). Repeat `--serve-env KEY=VALUE` to override inherited
  environment variables.
- Both `--site-url` and `--serve-ready-url` must be loopback HTTP(S) URLs. The
  ready URL defaults to `--site-url`; any response below HTTP 500 counts as ready,
  without following redirects. `--serve-ready-timeout-ms` defaults to `60000`.
- Both stdout and stderr go to `<artifacts>/serve.log`. If readiness times out
  (`serve-ready-timeout`) or the app exits before the session opens
  (`serve-exited`), `open` fails and includes a bounded log tail.
- On close, idle or lifetime expiry, owner SIGTERM, or browser failure, the
  owner sends SIGTERM to the app's process group and sends SIGKILL if it remains
  after five seconds. The session record, `status`, and close result include a
  `server` object with `pid`, `argv`, `logPath`, `state`, `exitCode`, and `signal`.
  Do not put secrets in argv; it is recorded and printed.

### Browser request rules

The `allow-mutation` switch is all or nothing. Request rules let a caller allow
writes to some endpoints, block others, and answer others with a canned
response the server never sees. They apply to `browser-session`
(`--request-rules <file>`, or `requestRules` in `BrowserSessionOpenOptions`)
and to `wordpress.browser-actions` (`request-rules=<file>`), including
`site-url` runs. The value is a path, `@<path>`, or an inline JSON object,
the same reference forms `steps-json` accepts.

```json
{
  "schema": "wp-codebox/browser-request-rules/v1",
  "applies_to": "non-safe",
  "default": "block",
  "method_override": { "query_params": ["_method"], "headers": ["x-http-method-override"] },
  "rules": [
    { "id": "deny.checkout", "methods": ["POST", "PUT", "PATCH", "DELETE"], "host": "shop.example.com", "path": "^/checkout", "decision": "block" },
    { "id": "mock.launch", "methods": ["POST"], "host": "api.example.com", "path": "^/sites/[^/]+/launch$", "decision": "fulfill", "response": { "status": 200, "json": { "success": true } } },
    { "id": "mock.public-settings", "methods": ["POST"], "path": "^/sites/[^/]+/settings$", "body": "\"blog_public\"\\s*:\\s*1", "decision": "fulfill", "response": { "status": 403, "json": { "code": "private" } } },
    { "id": "test-site.write", "methods": ["POST"], "host": "*.example.com", "path": "^/wp-json/wp/v2/sites/12345/", "decision": "allow" }
  ]
}
```

- `applies_to` is `non-safe` (the default) or `all`. With `non-safe`, a request
  skips the rules when both its method and its effective method are
  GET, HEAD, or OPTIONS.
- In each rule, `methods`, `host`, and `path` are optional. An absent field
  matches anything.
  - `host` is an exact host (or `host:port`), or a `*.` glob that matches
    subdomains only, not the bare domain.
  - `path` is a regex tested against the pathname plus the query string. Rule
    authors anchor their own patterns.
  - `body` is a regex tested against the request body as text. A request
    without a body never matches a rule that has one.
- `decision` is `allow`, `block`, or `fulfill`. A `fulfill` rule needs a
  `response`: `status` (200–599, default 200), optional `headers`, and either
  `json` (serialized, `application/json` unless `headers` sets a content type)
  or a string `body`. The page gets that response, and the request never
  reaches the server. A cross-origin request also gets the CORS headers that
  let the page read it (`access-control-allow-origin` echoing its origin, and
  `access-control-allow-credentials`). `default` is `allow` or `block` only.
- The first matching rule decides. If no rule matches, `default` decides.
- When `method_override` is set, the effective method is the first non-empty
  value from the listed query parameters, then from the listed headers. Rules
  match on the effective method, so `POST ?_method=DELETE` is decided as a
  DELETE.
- Rules only narrow access, never widen it. Writes still need
  `allow-mutation=true`, and the host network policy still applies to requests
  the rules allow. Without `allow-mutation`, sessions keep blocking every
  non-GET/HEAD request. A request blocked that way is recorded with rule
  `allow-mutation`.
- Validation fails with diagnostic code `invalid-browser-request-rules` and
  lists every issue: unknown fields, an invalid regex, duplicate or reserved
  rule ids (`default`, `allow-mutation`), a bad `decision`, or a `response`
  that is missing, invalid, or set on a rule that does not fulfill.
  `browser-session open` validates the file before it starts the session
  owner.
- Every decided request is recorded with `method`, `effective_method`, the URL
  (query values redacted), `rule` (the rule id or `default`), and `decision`,
  plus per-rule `counts` (`allowed`, `blocked`, and `fulfilled` once a rule
  has answered a request). Sessions write this to `network-policy.json` under
  `request_rules`. `wordpress.browser-actions` writes it to
  `files/browser/request-rules.json` and adds `summary.requestRules`.
- Each session act's observation lists the requests a rule answered in
  `fulfilled_requests` (`url`, `method`, `resource_type`, `status`,
  `request_rule`), so the caller knows which responses did not come from the
  server. They never appear in `failed_requests`.

Library callers use `openBrowserSession({ target, artifactsDirectory, args })`
or `openPlaygroundBrowserSession(...)` from `@automattic/wp-codebox-playground`,
and `browserSessionHostTool(session, { name, interactive })` to expose a session
as an agent host tool. The tool is read-only (path views only) unless
`interactive: true` is passed explicitly. The `product_site` viewer
(`product_page_view`) is built on this tool.

### Blocking requests

`blockRequests`, `unblockRequests`, and `navigate.block` abort matching
requests so you can bisect which request in a page flow causes an effect,
such as a server-side write or a redirect. They run in `browser-session act`
and `wordpress.browser-actions`. Matched requests are only aborted, with
Chromium's `blockedbyclient`. Responses are never mocked and requests are
never modified. To answer a request with a canned response, use
[request rules](#browser-request-rules).

```json
[
  { "kind": "blockRequests", "patterns": ["*domains/suggestions*", "/\\/sites\\/[^/]+\\/launch$/i"], "resourceTypes": ["xhr", "fetch"], "scope": "session" },
  { "kind": "navigate", "url": "/setup/launch", "block": ["*rest/v1.1/me/settings*"] },
  { "kind": "unblockRequests", "patterns": ["*domains/suggestions*"] },
  { "kind": "unblockRequests" }
]
```

- **Patterns** match the full request URL, including its query string. A
  `/source/flags` pattern is a regular expression (flags `i`, `m`, `s`, `u`).
  Any other pattern is a glob: `*` matches any run of characters, including
  `/`, and every other character is literal, so `?` and `.` need no escaping.
  A glob without `*` must match the whole URL. A step accepts up to 50
  patterns, each up to 500 characters, and at most 100 patterns can be active
  at once. An invalid pattern fails validation before any step runs.
- **`resourceTypes`** (optional) narrows a `blockRequests` step to Playwright
  resource types: `document`, `stylesheet`, `image`, `media`, `font`,
  `script`, `texttrack`, `xhr`, `fetch`, `prefetch`, `eventsource`,
  `websocket`, `manifest`, `other`.
- In `browser-session`, adding a block empties the HTTP cache so cached copies
  cannot load past it. The next load is therefore a cold one.
- **`scope`** sets how long a `blockRequests` step lasts:
  - `step` (default) covers the next step and any `waitFor`, `expect`, or
    `screenshot` steps right after it, because a page often sends a request
    after the click that caused it returns. Another `blockRequests` or
    `unblockRequests` step does not count as the next step. The block ends
    when any other step starts, or when the act ends.
  - `session` lasts until `unblockRequests` or close, across acts.
- **`navigate.block`** covers the document that navigation loads. That
  includes requests the document makes while later steps wait on it or
  interact with it. The block ends at the next `navigate`, `back`, `forward`,
  or `reload` step, or when the act ends.
- **`unblockRequests`** removes the listed patterns, compared as exact
  strings. With no `patterns`, it removes every active pattern, whatever its
  scope. Listing a pattern that is not active is a no-op.
- Blocking another request with the same pattern replaces the earlier
  entry, so the latest `scope` and `resourceTypes` apply.
- **Evaluation order.** Blocks are evaluated before everything else that
  inspects a request: the session's read-only guard, request rules, and
  preview routing. A request that no block pattern matches passes through to
  those unchanged. A blocked request never reaches a request rule, so it is
  missing from request-rule decisions and counts.
- **Session grants.** In a session, these steps need no grant and are allowed
  on a `--read-only` session, because aborting a request cannot write to the
  site.
- **Evidence.** A blocked request appears in the act observation's
  `failed_requests` with `blocked_pattern` (the matching pattern) and
  Chromium's `net::ERR_BLOCKED_BY_CLIENT` failure text (currently
  `net::ERR_BLOCKED_BY_CLIENT.Inspector`). Like entries that a rule blocked,
  it is never the entry dropped when the per-act limit of 50 is reached. With
  network capture (`browser-session open --capture network`, or
  `wordpress.browser-actions capture=network`), its `network.jsonl` record is
  the `requestfailed` entry with `blocked: true` and `blockedPattern`. A
  session's `network-policy.json` adds `blocked_patterns`, a list of
  `{ pattern, blocked }` counts, once any pattern has blocked a request.
  Recorded URLs are redacted the same way as other network entries.

## Previews

For interactive review, pass `--preview-hold-seconds <duration>` to keep the live preview server available briefly after artifact capture. The command emits `artifacts.preview.url` and `files/review.json` includes a matching top-level `preview` object with lifecycle and expiry details. The hold cap defaults to 3600 seconds; local operators may raise it with `WP_CODEBOX_PREVIEW_HOLD_MAX_SECONDS` up to the hard 24-hour ceiling.

```bash
npm run wp-codebox -- run \
  --mount ./examples/simple-plugin:/wordpress/wp-content/plugins/simple-plugin \
  --command wordpress.run-php \
  --arg code-file=./examples/simple-plugin/probe.php \
  --artifacts ./artifacts \
  --preview-hold-seconds 15m \
  --json
```

The v1 preview is a held live contained WordPress runtime. When `--preview-hold-seconds` is omitted, the preview field still records the URL observed during capture, but the runtime is destroyed on command completion and the URL is marked `expired-on-completion`. Artifact replay from `blueprint.after.json` remains partial and is a separate future preview mode.

For tunnel-first review, reserve the local port in the tunnel command and pass that same port to WP Codebox. `--preview-port <n>` makes WP Codebox expose Playground through a fixed local proxy port instead of reporting Playground's default random port, and `--preview-public-url <url>` reports the tunnel URL in `artifacts.preview.url`, `metadata.json`, and `files/review.json`.

```bash
kimaki tunnel -- sh -c 'npm run wp-codebox -- run \
  --mount ./examples/simple-plugin:/wordpress/wp-content/plugins/simple-plugin \
  --command wordpress.run-php \
  --arg code-file=./examples/simple-plugin/probe.php \
  --artifacts ./artifacts \
  --preview-hold-seconds 15m \
  --preview-port 4173 \
  --preview-public-url "$TRAFORO_URL" \
  --json'
```

When a caller exposes the local Playground through a tunnel or proxy, pass `--preview-public-url <url>` to report that public URL in `artifacts.preview.url`, `metadata.json`, and `files/review.json`. WP Codebox also passes the same URL to Playground as `site-url` and defines `WP_HOME` / `WP_SITEURL` in the sandbox config, so WordPress-generated links and canonical redirects align with the public preview URL. The local proxy URL remains recorded as `preview.localUrl`. If the fixed port is already occupied, WP Codebox fails clearly with `EADDRINUSE` and the requested `--preview-port` value.

Playground's content-addressed `custom-*.zip` WordPress archives are retained separately from stable release archives and cleaned after runtime use. The custom cache defaults to a seven-day age limit, 1 GiB, and 20 archives. Configure those bounds with `WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_MAX_AGE_MS`, `WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_MAX_BYTES`, and `WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_MAX_COUNT`. Active locks and runtimes use token-owned renewable leases; configure their duration with `WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_LEASE_MS` and crashed legacy lock recovery with `WP_CODEBOX_PLAYGROUND_CUSTOM_ARCHIVE_STALE_LOCK_MS`. All maintenance uses `WP_CODEBOX_PLAYGROUND_WORDPRESS_CACHE_DIR` when set. The Playground runtime package exports `maintainPlaygroundCustomArchiveCache()` for deterministic `diagnose`, `dry-run`, and `apply` evidence, including filesystem protections, orphan sidecars, logical bytes removed, estimated allocated inode bytes removed, and the concurrently observed filesystem free-space delta.

Remote-host previews can opt into `--preview-bind <host>` with `--preview-port`. The flag changes the WP Codebox preview proxy bind address only; the upstream runtime server remains loopback-bound until backend bind-host control is available. The default stays `127.0.0.1`. Use `--preview-bind 0.0.0.0` only behind trusted firewall, tunnel, or reverse-proxy controls because the sandbox preview is reachable for the hold duration.
