# Recipe Contract

WP Codebox recipes use the `wp-codebox/workspace-recipe/v1` schema. A recipe is
a declarative sandbox setup plus ordered workflow steps. The CLI validates the
recipe before booting the selected WordPress runtime, then returns a structured
artifact bundle after execution.

Use the generated schema and command catalog as the source of truth:

```bash
npm run wp-codebox -- schema recipe --json
npm run wp-codebox -- commands --json
```

Validate recipes before using them in CI or documentation examples:

```bash
npm run wp-codebox -- recipe validate --recipe ./path/to/recipe.json --json
npm run wp-codebox -- recipe-run --recipe ./path/to/recipe.json --dry-run --json
```

`recipe-run` derives the runtime policy from the recipe by default. To run with a
stricter or caller-owned policy, pass `--policy <json|file>` to both validation
and execution:

```bash
npm run wp-codebox -- recipe validate --recipe ./path/to/recipe.json --policy ./runtime-policy.json --json
npm run wp-codebox -- recipe-run --recipe ./path/to/recipe.json --policy ./runtime-policy.json --json
```

The override must include every runtime command required by recipe setup, probes,
and workflow steps. Use `recipe-run --dry-run --json` to inspect the resolved
`plan.policy.commands` list before tightening a policy.

## Minimal Shape

```json
{
  "schema": "wp-codebox/workspace-recipe/v1",
  "runtime": {
    "backend": "wordpress",
    "wp": "latest"
  },
  "inputs": {
    "mounts": [
      {
        "source": "../my-plugin",
        "target": "/wordpress/wp-content/plugins/my-plugin",
        "mode": "readonly"
      }
    ]
  },
  "workflow": {
    "steps": [
      {
        "command": "wordpress.run-php",
        "args": ["code=echo get_bloginfo( 'name' );"]
      }
    ]
  }
}
```

`runtime.backend` may be omitted. When present, `wordpress` is the neutral
WordPress runtime name and currently resolves to the WordPress Playground backend.
Existing recipes that specify `wordpress-playground` continue to work as a
compatibility spelling.

Input mounts capture artifacts by default. A large readwrite mount whose
mutations are runtime-only can set `"captureArtifacts": false` to skip its
pre-run baseline and post-run file/diff capture without changing mount access.

Raw Playground-oriented fields such as `runtime.blueprint`, `runtime.phpVersion`,
`runtime.wordpressInstallMode`, and Playground backend packages are advanced
compatibility fields. Prefer the neutral `wordpress` backend and recipe inputs
for new runtime setup where possible.

## Playground PHP bootstrap settings

Playground disables opcache by default (`opcache.enable = 0` and
`opcache.enable_cli = 0`) in a `php.ini` mounted before PHP initializes. The
php-wasm file cache is slower than compiling scripts from source. To opt back
in, set `inputs.pluginRuntime.php.bootstrapIniEntries`, for example:

```json
{
  "opcache.enable": "1",
  "opcache.enable_cli": "1",
  "opcache.file_cache": "/tmp/opcache"
}
```

Recipe bootstrap entries override these defaults. Use `bootstrapIniEntries`,
not runtime `iniEntries`, for opcache settings that must apply at PHP startup.
The defaults do not affect the choice of Playground runner.

## Host Process Execution

`runtime.hostProcess` controls where PHP process functions run: `exec()`,
`shell_exec()`, `system()`, `passthru()`, `popen()` and `proc_open()`.

- `none` is the default, and omitting the field means the same. Playground's
  sandboxed spawn handler stays in place. It runs only php-wasm's own `php`,
  `ls` and `pwd`, and every other command exits 127. Host processes are
  unavailable.
- `shell` installs a spawn handler that runs each command on the host:
  - String commands go through `/bin/sh -c <command>`.
  - Argv commands (`proc_open([...])`) run directly, as in native PHP.
  - stdin, stdout, stderr and the exit status are streamed.
  - Command strings are never parsed, filtered or allowlisted.
  - Codebox's own sandbox PHP binary, `/internal/shared/bin/php`, used by
    PHPUnit process isolation, still runs inside php-wasm. That binary does not
    exist on the host.

```json
{ "runtime": { "backend": "wordpress-playground", "hostProcess": "shell" } }
```

The PHPUnit recipe builder accepts the same option as `hostProcess: "shell"`.

When `shell` is on, PHP and host commands share these paths:

- **Temp directory.** Each run creates a host directory,
  `<os tmpdir>/wp-codebox-host-process-*`, and mounts it into PHP at the same
  absolute path.
  - PHP's `sys_temp_dir` points at it, so `sys_get_temp_dir()` and `tempnam()`
    return paths the host command can open unchanged.
  - Host commands get the same path in `TMPDIR`.
  - The directory is removed when the runtime is disposed.
  - PHP's virtual `/tmp` is not shared, so pass `sys_get_temp_dir()` paths to
    host commands, not literal `/tmp` paths.
- **Working directory.** A command's working directory is PHP's working
  directory, or the `proc_open()` `$cwd`, translated through the run's mounts.
  - `/wordpress` maps to the WordPress directory, and each recipe mount maps to
    its host source.
  - Unmapped virtual paths fall back to the shared temp directory.
- **Environment.** Host commands get:
  - the host `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*` and
    `TZ`;
  - the run's `runtimeEnv` and distribution env (`DB_*` and similar);
  - resolved `secretEnv` targets;
  - `TMPDIR`.

  An explicit `proc_open()` `$env` overrides these. PHP sees the same `PATH`
  and `TMPDIR` through `getenv()`.

Known limitation: php-wasm's `popen()` path does not propagate exit codes, for
any spawn handler. This path is used by `exec()`, `system()`, `passthru()` and
`shell_exec()`, so their `$result_code` is not the host status, but their output
is. `proc_open()` with `proc_close()` returns the host exit status.

**Trust boundary.** `shell` lets the code under test run arbitrary host commands
with the privileges of the WP Codebox process:

- the host user;
- the host filesystem outside the mounts;
- the host network, regardless of `policy.network`;
- any secrets passed to the run.

Enable it only for trusted review and gate runs on disposable or CI hosts.
Never enable it for untrusted plugins, agent-authored code or shared
multi-tenant hosts.

Every run with the capability on records it:

- a `runtime.host-process-execution` lifecycle event;
- a `hostProcessExecution` block in the bundle `metadata.json`, with schema
  `wp-codebox/host-process-execution/v1`. It holds the mode, the shared temp
  directory, the working-directory mappings and the forwarded environment
  variable names. Values are never recorded.
- a `host-process-execution` entry in `files/review.json` `riskFlags`.

## Stable Field Names

Recipe field names are case-sensitive. The current recipe schema accepts these
top-level fields:

- `schema`
- `distribution`
- `runtime`
- `inputs`
- `workflow`
- `fuzzRun`
- `adversarialCampaigns`
- `artifacts`
- `probes`
- `metadata`

`inputs` accepts these fields:

- `mounts`
- `workspaces`
- `workspace_preloads`
- `extra_plugins`
- `extra_themes`
- `component_manifest`
- `dependency_overlays`
- `runtimeEnv`
- `secretEnv`
- `services`
- `externalServices`
- `pluginRuntime`
- `fixtureDatabases`
- `fixtureUsers`
- `userSessions`
- `browserActors`
- `siteSeeds`
- `stagedFiles`
- `sourcePackages`
- `agent_bundles`
- `inherit`
- `inheritance`

Use `inputs.extra_plugins`, not `inputs.extraPlugins`. The camelCase form is an
old docs/example drift and is not part of `wp-codebox/workspace-recipe/v1`.

Use `inputs.agent_bundles`, not `inputs.agentBundles`, for runtime agent bundle
imports.

Use `inputs.workspace_preloads` for generic `agent-runtime/workspace-preload`
artifact contracts. WP Codebox materializes declared repositories as sandbox
workspace mounts; callers own the policy that decides which artifacts to pass.

## Bounded Step Continuation

A workflow step can repeat a JSON-producing command in the same runtime and map
values from one result into the next invocation. The contract uses RFC 6901 JSON
Pointers and always requires a finite `maxIterations`:

```json
{
  "command": "wordpress.ability",
  "args": [
    "name=example/resumable-operation",
    "input={\"url\":\"https://example.com/\"}"
  ],
  "continuation": {
    "maxIterations": 100,
    "while": {
      "pointer": "/result/continuation",
      "equals": true
    },
    "inputMappings": [
      {
        "from": "/result/receipt",
        "to": {
          "arg": "input",
          "pointer": "/receipt"
        }
      }
    ]
  }
}
```

The runner evaluates pointers against `execution.result.json`, falling back to a
JSON object parsed from stdout. Each mapping updates one JSON-valued `key=value`
argument while preserving all unrelated arguments. Missing or malformed values,
ambiguous target arguments, command failures, and a still-matched predicate at
the iteration limit fail closed. Continuation is unavailable for synthetic and
host-executed recipe helpers such as workload collection, workload manifests,
fanout, bounded plans, checkpoints, and fuzz suites. A continuation accepts at
most 64 input mappings; argument names and JSON Pointers are length-bounded. The
terminal command result stays compatible with normal step consumers.
Per-iteration evidence records argument and result SHA-256 digests, byte counts,
and a result preview only when it is at most 4 KiB. Predicate equality evidence
follows the same 4 KiB preview bound. Failed and timed-out steps retain partial
bounded `wp-codebox/recipe-continuation-evidence/v1` evidence in their failure
record.

## Adversarial Campaigns

`adversarialCampaigns` additively declares deterministic corpus campaigns without
changing authored `fuzzRun.cases`. Each corpus action selects a registered
`caseTemplates` id. Generated plans interpolate `{{case.id}}`, `{{case.input}}`,
`{{action.input}}`, `{{action.inputBase64}}`, `{{matrix}}`, and
`{{matrix.<name>}}` into template arguments, then execute the resulting phases
through the existing runtime-backed fuzz suite, checkpoint, episode, command
policy, and artifact lifecycle.

The built-in mutator registry contains `scalar`, `structured`, `binary`, and
`sequence`; the initial neutral oracle registry contains `runtime-status`.
Required capabilities fail recipe validation before services or runtimes start.
Optional capabilities are reported with explicit availability in run evidence.
Concurrency above one requires an `isolated-workers` capability and therefore
fails closed until the selected recipe runtime provides isolated workers.

Run and replay through stable CLI routes:

```bash
wp-codebox adversarial run --recipe examples/recipes/adversarial-stateful.json --json
wp-codebox adversarial replay --recipe recipe.json --replay files/adversarial/<campaign>/replay/<fingerprint>.json --json
```

Every campaign writes a bounded nested bundle under
`files/adversarial/<campaign>/`, including the result, fingerprint-addressed
findings, minimized replay envelopes, a manifest, and secret-scan evidence. The
parent artifact manifest retains all nested files. Interruption returns bounded
partial campaign evidence before the recipe runner performs its normal runtime
and service teardown.

## External Service Boundaries

Use `inputs.externalServices` to declare reviewer-safe boundaries for services a
recipe may observe while collecting browser or runtime evidence. The primitive is
product-neutral: it names the boundary, classifies the environment, declares host
sets, records the write policy, and lists secret environment variable names
without serializing secret values.

```json
{
  "inputs": {
    "externalServices": [
      {
        "id": "checkout-staging",
        "label": "Checkout staging API",
        "environment": "staging",
        "allowedHosts": ["api.example.test"],
        "blockedHosts": ["api.example.com"],
        "writes": "record-only",
        "secretEnv": ["CHECKOUT_API_TOKEN"],
        "redaction": {
          "policy": "redact-fields",
          "fields": ["authorization", "set-cookie"]
        }
      }
    ]
  }
}
```

Supported `environment` values are `local`, `fixture`, `staging`, `production`,
and `external`. Supported `writes` values are `forbidden`, `record-only`, and
`allowed-with-approval`. Supported redaction policies are `metadata-only`,
`redact-fields`, and `omit`.

Dry-run plans, run attestations, failure diagnostics, and browser evidence expose
only the declared boundary metadata and secret env names. When browser evidence
contains network-policy host observations, WP Codebox adds a safe correlation
summary from observed hosts to declared boundary ids where host names match
`allowedHosts` or `blockedHosts`.

## Extra Plugins

`inputs.extra_plugins` mounts additional WordPress plugins before workflow steps
run. Each entry requires `source` or `sourcePath` and may include `sourceSubdir`,
`mountSlug`, `pluginFile`, `activate`, `loadAs`, `composer`, and `sha256`.
`sourcePath` is the source root, `sourceSubdir` is an optional plugin directory
below that root, `mountSlug` is the WordPress plugin directory, and `pluginFile`
is relative to the mounted plugin slug. Local plugins are mounted as shipped;
the presence of `composer.json` does not install dependencies or mutate the
source. Set `composer` to `install` only when a source-form plugin requires a
missing `vendor/autoload.php`. WP Codebox then runs Composer in a temporary copy.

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
        "source": "../caller-runtime-substrate",
        "slug": "caller-runtime-substrate",
        "pluginFile": "caller-runtime-substrate/caller-runtime-substrate.php",
        "activate": false,
        "loadAs": "mu-plugin"
      },
      {
        "sourcePath": "../monorepo",
        "sourceSubdir": "plugins/example-plugin",
        "mountSlug": "example-plugin",
        "pluginFile": "example-plugin/example-plugin.php",
        "composer": "install"
      }
    ]
  }
}
```

Supported `loadAs` values:

- `plugin`: mount below `/wordpress/wp-content/plugins/<slug>` and activate when
  `activate` is not `false`. Composer autoloaders are preloaded only for these
  active plugin inputs; an inactive plugin is mounted without executing its
  `vendor/autoload.php`.
- `mu-plugin`: mount below
  `/wordpress/wp-content/mu-plugins/wp-codebox-runtime/<slug>` and load through
  WP Codebox's generated MU-plugin loader. Use this for sandbox runtime
  substrate, not user-visible plugins.

For local plugins in a monorepo, declare `sourceRoot` and `sourceSubpath` to
mount a plugin subdirectory while allowing readonly staging to follow symlinks
elsewhere inside the declared root. A `sourceRoot` that does not contain the
plugin directory is ignored, so prepared plugin copies stay authoritative; a
subpath that resolves outside the root through a symlink is rejected. Without a
containing `sourceRoot`, the plugin directory is the boundary.
Escaping, dangling, and cyclic symlinks are skipped and reported in runtime evidence.

On Playground, caller-owned plugin directories are staged so runtime writes do
not change the source. ZIP plugins extracted into a run-owned tree of regular
files and directories mount directly from that tree, which is discarded after
runtime teardown. ZIPs containing symlinks still use readonly staging.

External HTTPS zip downloads are gated by `WP_CODEBOX_ALLOW_NETWORK_DOWNLOADS=1`.
Local paths are resolved relative to the recipe file.
Transient download failures are retried, and `WP_CODEBOX_SOURCE_CACHE_DIR` enables
an optional download cache for plugin and theme sources; see
[Source download retries and cache](cli-reference.md#source-download-retries-and-cache).

## Extra Themes

`inputs.extra_themes` mounts additional WordPress themes before workflow steps
run, resolved through the same local/local-zip/HTTPS-zip source layer and
`sha256` pinning as `inputs.extra_plugins`. Each entry requires `source` or
`sourcePath` and may include `sourceSubdir`, `mountSlug`, `activate`, and
`sha256`. Themes have no plugin-style entrypoint; the contract is `style.css`
carrying a non-empty `Theme Name` header, an optional `Template` header naming
a parent theme slug, and one of `index.php`, `templates/index.html`, or
`block-templates/index.html`. A remote source cannot be inspected before it is
downloaded, so this contract is checked after materialization, not at recipe
validation time.

```json
{
  "inputs": {
    "extra_themes": [
      {
        "source": "https://github.com/example/theme/releases/download/v1.0.0/theme.zip",
        "slug": "example-theme",
        "sha256": "…",
        "activate": true
      },
      {
        "source": "../child-theme",
        "slug": "example-theme-child"
      }
    ]
  }
}
```

Each theme mounts below `/wordpress/wp-content/themes/<slug>`. At most one
entry may set `activate: true`; that theme is activated with `switch_theme`,
not `activate_plugin`. A child theme's `Template` header must name another
`extra_themes` entry's slug, and that parent must itself be a standalone theme
(no `Template` header of its own). External HTTPS zip downloads are gated by
`WP_CODEBOX_ALLOW_NETWORK_DOWNLOADS=1`. Local paths are resolved relative to
the recipe file.

## Source Packages

`inputs.sourcePackages` materializes local recipe source directories below the
sandbox workspace. It is directory-only; use `inputs.stagedFiles` for single-file
staging. Each package declares a stable `name`, local `source`,
workspace-relative `target`, optional `allow`/`deny` path filters, and optional
provenance artifact registration.

```json
{
  "inputs": {
    "sourcePackages": [
      {
        "name": "fixture-plugin",
        "source": "./fixtures/plugin",
        "target": "packages/fixture-plugin",
        "allow": ["src*", "composer.json"],
        "deny": ["src/secrets*"],
        "artifact": true
      }
    ]
  }
}
```

Targets are normalized under `/workspace` when they are not already absolute
workspace paths. Materialization uses WP Codebox prepared-source exclusions,
applies `deny` before `allow`, hashes the copied package, and writes
`.wp-codebox-source-package.json` into the staged package root with source,
filter, target, digest, and timestamp provenance. Validation emits blockers for
unsafe names, paths, and filters before runtime setup.

`recipe build template` compiles declarative source package input into generated
artifact declarations while preserving `inputs.sourcePackages`, so callers use
the same validation and run path as hand-written recipes without duplicate
mounts.

```bash
npm run wp-codebox -- recipe build template --options ./template-options.json --output ./recipe.json
```

## Workflow Steps

Workflow steps are ordered command invocations:

```json
{
  "command": "wordpress.wp-cli",
  "args": ["command=option get home"]
}
```

Each `args` entry is a string. Command-specific argument names and repeatability
come from the command catalog:

```bash
npm run wp-codebox -- commands --json
```

Use `allowFailure: true` or `advisory: true` for evidence-only workflow steps.
Failed advisory steps are reported in `advisoryFailures` and do not make an
otherwise successful recipe return `success: false`.

### Parallel Browser Probes

Playground recipe `wordpress.browser-probe` commands share one lazily launched
Chromium browser, with a fresh context for each probe. Use the file references
in the step output or `browserEvidence` to find its captures under
`files/browser/probe-*/`; standalone probes still use `files/browser/`.

By default, steps run serially. Give consecutive independent browser probes in
one workflow phase (`before`, `steps`, or `after`) the same `parallelGroup` to
opt in to overlap:

```json
{
  "runtime": { "workers": 2 },
  "workflow": {
    "steps": [
      { "command": "wordpress.browser-probe", "args": ["url=/site-a/"], "parallelGroup": "homepages" },
      { "command": "wordpress.browser-probe", "args": ["url=/site-b/"], "parallelGroup": "homepages" }
    ]
  }
}
```

Group names use letters, numbers, underscores, and hyphens. Grouped probes
cannot use `continuation` or `pluginInput`. Only group probes that do not depend
on one another or compete over mutable WordPress state: browser contexts are
isolated, but the site is shared. Each wave runs at most `runtime.workers`
probes (one by default). Results are published in recipe order with each probe's
own timings, assertions, and artifacts. A required step failure stops the
recipe after the already-started wave settles; advisory failures are recorded
without stopping subsequent waves.

### Phased Plugin Inputs

A required workflow step may declare `pluginInput` to consume one named artifact
from `artifacts.typed` before later steps continue. WP Codebox collects the JSON
inside the live runtime, applies the declared JSON Pointer projection, resolves
packages on the host, mounts and activates them in the same runtime, verifies
plugin readiness, and then resumes the workflow.

```json
{
  "workflow": {
    "steps": [
      {
        "command": "wordpress.wp-cli",
        "args": ["command=example plan --output=/tmp/provider-plan.json"],
        "pluginInput": {
          "artifact": "provider-plan",
          "packages": {
            "resolver": "wordpress.org-latest-stable",
            "items": "/entries",
            "map": {
              "slug": "/slug",
              "pluginFile": "/plugin_entrypoint"
            }
          }
        }
      },
      { "command": "wordpress.wp-cli", "args": ["command=example import"] }
    ]
  },
  "artifacts": {
    "typed": [
      {
        "name": "provider-plan",
        "type": "example/provider-plan",
        "path": "/tmp/provider-plan.json",
        "required": true,
        "parseJson": true,
        "contentType": "application/json",
        "payloadSchema": "example/provider-plan/v1"
      }
    ]
  }
}
```

`immutable-archive` is the default resolver and requires `source`, `sha256`, and
`slug` pointer mappings. `wordpress.org-latest-stable` accepts `slug` and an
optional `pluginFile`, resolves the exact current version through the
WordPress.org API on the host, and accepts packages only from
`downloads.wordpress.org`. This explicit resolver authorizes that bounded host
download without enabling network access inside WordPress. Typed artifact
identity, projected package count, resolver, resolved source/version/digest,
mount, activation, readiness, and failures remain visible in recipe evidence.
Local paths, Composer execution, MU-plugin loading, ambient stdout, and inferred
key-name mappings are not accepted from phased artifacts.

## Fuzz Case Runs

Recipes may declare a bounded, deterministic fuzz case skeleton with
`fuzzRun.schema: "wp-codebox/fuzz-run/v1"`. This primitive does not generate
inputs or implement a fuzzing strategy. It gives callers a generic way to name
cases, attach input/hash/replay metadata, and run setup/action/assert/teardown
phases through the same command machinery as normal workflow steps.

Each case requires a stable `case_id` and at least one `action` step:

```json
{
  "schema": "wp-codebox/workspace-recipe/v1",
  "workflow": {
    "steps": [{ "command": "inspect-mounted-inputs" }]
  },
  "fuzzRun": {
    "schema": "wp-codebox/fuzz-run/v1",
    "cases": [
      {
        "case_id": "case-001",
        "input": { "path": "/example" },
        "inputHash": { "algorithm": "sha256", "value": "abc123" },
        "phases": {
          "setup": [{ "command": "wordpress.run-php", "args": ["code=update_option('case','case-001');"] }],
          "action": [{ "command": "wordpress.wp-cli", "args": ["command=option get case"] }],
          "assert": [{ "command": "wordpress.run-php", "args": ["code=if (get_option('case') !== 'case-001') { exit(1); }"] }],
          "teardown": [{ "command": "wordpress.run-php", "args": ["code=delete_option('case');"] }]
        },
        "artifacts": [{ "name": "case-log", "path": "/tmp/wp-codebox/fuzz/case-001.json" }],
        "replay": { "seed": "seed-001", "inputRef": "fixtures/cases/case-001.json" }
      }
    ]
  }
}
```

The runtime output includes `fuzzRun.schema: "wp-codebox/fuzz-run-result/v1"`
with per-case status, timing, command references/results, declared artifact
references, diagnostics, and replay metadata placeholders. Fuzz case phase steps
are ordinary recipe commands, so command permissions and validation come from the
existing command catalog.

### Plugin State

Use `wordpress.plugin-setup` for bounded plugin installation and inventory in a
contained runtime. It accepts WordPress.org slugs only; paths, URLs, and package
files are rejected so callers cannot mutate or read parent-site paths.

```json
{
  "command": "wordpress.plugin-setup",
  "args": ["action=install", "plugin=my-plugin", "activate=true"]
}
```

Use `wordpress.plugin-state` when a recipe or runtime caller needs structured
WordPress plugin state instead of shelling out to `wp plugin` directly. The
command accepts a plugin slug, plugin file, or plugin path and can report,
activate, or deactivate the resolved plugin with WordPress plugin APIs.

```json
{
  "command": "wordpress.plugin-state",
  "args": ["action=activate", "plugin=my-plugin"]
}
```

The result uses the `wp-codebox/wordpress-plugin-state/v1` schema and includes
the requested action, resolved target identity, before/after active plugin
lists, network-active plugin lists where multisite is available, multisite
support notes, diagnostics, errors, and `artifactRefs`.

Recipes and runtime-backed fuzz workloads may use `wordpress.ensure-plugin-active`
as the public ensure-active form. It accepts the same plugin target arguments and
executes the `wordpress.plugin-state` activation contract.

Use `wordpress.theme-setup` for bounded theme installation, switching, and
inventory in a contained runtime:

```json
{
  "command": "wordpress.theme-setup",
  "args": ["action=switch", "theme=twentytwentysix"]
}
```

The plugin/theme setup result schemas include the requested action, target slug,
current inventory, operation diagnostics, errors, and `artifactRefs`.

## Runtime Checkpoints

Recipes can create named checkpoints and restore them later in the same run.
Checkpoints are generic runtime isolation primitives for bounded mutation loops;
they are not a high-volume fuzz runner.

```json
{
  "workflow": {
    "steps": [
      { "command": "wp-codebox.checkpoint-create", "args": ["name=baseline"] },
      { "command": "wordpress.run-php", "args": ["code=update_option( 'example_flag', 'mutated' );"] },
      { "command": "wp-codebox.checkpoint-restore", "args": ["name=baseline"] },
      { "command": "wp-codebox.checkpoint-list" }
    ]
  }
}
```

Supported commands:

- `wp-codebox.checkpoint-create` captures the current runtime state under `name`.
- `wp-codebox.checkpoint-restore` restores a previously created `name`.
- `wp-codebox.checkpoint-list` emits metadata for checkpoints created in the run.

Checkpoint create accepts the same snapshot scoping arguments as
`wordpress.capture-state-bundle`, plus optional `metadata-json`. Unsupported
runtime backends fail closed with a structured
`wp-codebox/runtime-checkpoint-failure/v1` diagnostic and exit code `1`.

## REST Benchmark Workloads

Recipes can pass REST profiling workloads to `wordpress.bench` with
`workloads-json`. A workload may use `route_matrix` to declare a bounded set of
REST requests; the runtime expands each route into the existing `rest-request`
step and returns normal benchmark scenarios/artifacts.

Workloads may also use a configured `rest-db-query-profiler` step to run one or
more `rest_request_cases`, bracket each REST request with `$wpdb->queries`, and
return bounded, redacted query-profile metrics plus the typed
`rest-db-query-profile` benchmark artifact.

## Command Diagnostics

Recipe steps may opt into bounded per-command diagnostics with a `diagnostics`
object. Capture is disabled by default. The first supported capture kind is
`wpdb-queries` on `wordpress.run-php`, which records redacted SQL fingerprints
from `$wpdb->queries` around the command and links a structured
`wp-codebox/command-diagnostics/v1` artifact from the execution result.

```json
{
  "command": "wordpress.run-php",
  "args": ["code=$wpdb->get_results('SELECT * FROM wp_posts WHERE ID = 123');"],
  "diagnostics": {
    "capture": ["wpdb-queries"],
    "maxItems": 25,
    "maxBytes": 32768
  }
}
```

The same command also accepts `capture-diagnostics=wpdb-queries`,
`diagnostics-max-items=<n>`, and `diagnostics-max-bytes=<n>` args for direct
runtime callers. Limits are capped at 500 records and 524288 serialized bytes.

```json
{
  "command": "wordpress.bench",
  "args": [
    "plugin-slug=woocommerce",
    "iterations=3",
    "warmup-iterations=1",
    "workloads-json=[{\"id\":\"rest-catalog\",\"source\":\"config\",\"route_matrix\":[{\"id\":\"products-list\",\"method\":\"GET\",\"path\":\"/wc/v3/products\",\"params\":{\"per_page\":10}}],\"run\":[{\"type\":\"rest-db-query-profiler\",\"rest_request_cases\":[{\"id\":\"products-list\",\"method\":\"GET\",\"path\":\"/wc/v3/products\",\"params\":{\"per_page\":10}}]}],\"artifacts\":{\"route-summary\":{\"path\":\"bench/rest-route-summary.json\",\"kind\":\"json\",\"source\":\"scenario-artifact\"}}}]"
  ]
}
```

Use site seeds, fixture databases, or staged files for product-specific data
setup. Use `artifacts` on the workload for declared per-scenario outputs that
downstream lab tooling should extract from `benchResults` or an artifact bundle.

## Fixture Imports And Bootstrap Declarations

`inputs.siteSeeds` is the generic fixture import primitive. JSON fixture seeds
import through WordPress APIs for posts, options, terms, users, media, active
plugins, and active theme declarations. Those APIs can make semantic identifiers
stable, such as post slugs, term slugs, option names, user logins, plugin files,
and theme stylesheets. They cannot guarantee numeric primary keys.

Use `deterministicIds` to make that boundary explicit:

```json
{
  "inputs": {
    "siteSeeds": [
      {
        "type": "fixture",
        "name": "demo-content",
        "source": "fixtures/content.json",
        "format": "json",
        "deterministicIds": {
          "strategy": "platform-identifiers",
          "onUnsupported": "block"
        },
        "scopes": {
          "posts": { "slugs": ["home"] },
          "options": { "names": ["blogname"] }
        }
      }
    ]
  }
}
```

When `onUnsupported` is `block`, WP Codebox reports a validation/runtime blocker
if the generic importer sees numeric `id`/`ID` fixture fields or a recipe requests
the `numeric` strategy. Custom importers may add format-specific support later,
but the generic contract stays honest about what platform APIs can guarantee.

Recipes may also attach reusable bootstrap declarations to a site seed:

```json
{
  "bootstrap": {
    "multisite": {
      "enabled": true,
      "install": "subdomain",
      "sites": [{ "domain": "example.test", "path": "/", "title": "Example" }]
    },
    "domains": [{ "domain": "example.test", "path": "/", "primary": true }]
  }
}
```

The Playground backend executes these declarations before fixture import. It
creates the declared WordPress sites in deterministic order, uses the declared
primary domain for the network main site, and automatically routes those
first-party hosts through the local preview without adding them to the external
network allowlist. Runtime site-seed evidence records the requested and effective
network/site identities under `topology`.

Mapped-domain browser evidence is exact for anonymous requests: page navigation,
redirects, subresources, and root-relative REST requests retain the browser's
original `Host` identity. Fixture-user browser authentication is materialized per
declared host. Evidence reports that behavior as `per-host-materialized` and does
not claim production cross-domain cookie parity. Backends without executable
topology support fail recipe validation with an unsupported-capability diagnostic.
Existing recipes without an enabled site-seed multisite declaration keep their
current path-based behavior.

## Fixture Users And User Sessions

Recipes can declare named WordPress fixture users in `inputs.fixtureUsers` and
named command execution sessions in `inputs.userSessions`. A fixture user is a
generic WordPress user contract: `name`, optional `userId`, `username`, `email`,
`role`, `displayName`, and `password`. Commands that support user/session
resolution can accept `user=<name>` or `session=<name>`.

`userSessions` reference a fixture user by name. Session artifacts such as
browser storage state, cookie jars, or tokens are metadata only and must be
declared with `redactionRequired: true`; command output reports only safe
structured metadata such as schema, selected user name/role, artifact kind/path,
and the redaction flag.

```json
{
  "inputs": {
    "fixtureUsers": [
      { "name": "admin", "username": "fixture-admin", "role": "administrator" }
    ],
    "userSessions": [
      {
        "name": "admin-browser",
        "user": "admin",
        "artifacts": [
          { "kind": "browser-storage-state", "path": "files/browser-storage-state/storage-state.json", "redactionRequired": true }
        ]
      }
    ]
  },
  "workflow": {
    "steps": [
      { "command": "wordpress.rest-request", "args": ["path=/wp/v2/users/me", "session=admin-browser"] }
    ]
  }
}
```

```json
{
  "command": "wordpress.browser-actions",
  "args": ["url=/", "steps-json=[...]"],
  "advisory": true
}
```

Browser interaction scripts support a generic `callTool` verifier step shape for
caller-owned external checks:

```json
{
  "kind": "callTool",
  "tool": "client/check_status",
  "input": { "url": "https://example.test/status", "expected": "ready" }
}
```

### Coordinated Browser Actors

`inputs.browserActors` names the authenticated actors available to coordinated
browser scenarios. Every actor must explicitly reference an existing
`inputs.userSessions` entry. This keeps browser identity declarative and avoids
ambient session selection.

```json
{
  "inputs": {
    "fixtureUsers": [
      { "name": "author", "username": "fixture-author", "role": "editor" },
      { "name": "reviewer", "username": "fixture-reviewer", "role": "editor" }
    ],
    "userSessions": [
      { "name": "author-session", "user": "author" },
      { "name": "reviewer-session", "user": "reviewer" }
    ],
    "browserActors": [
      { "name": "author", "userSession": "author-session" },
      { "name": "reviewer", "userSession": "reviewer-session" }
    ]
  }
}
```

Pass the public `wp-codebox/browser-multi-actor-scenario/v1` object as
`wordpress.browser-scenario` `scenario-json`. It uses actor names, a seed, action
ids, optional named barriers, and bounded request gates. Each actor receives an
isolated authenticated Playwright context and page. The scenario summary records
the complete input and deterministic schedule; actor-scoped screenshots, traces,
console, network, step, and error files are written before deterministic teardown,
including when a barrier or gate times out.

Actions are launched in the seed-derived schedule order. A barrier holds its
declared actors until every participant arrives. A request gate only holds the
declared actor's matching URL; `occurrence` selects which matching request to
hold (default `1`), and an action releases named gates in its declared order.
Timeouts abort held requests, release all waits, and retain partial replay and
actor evidence. Scenarios without `actors` keep the normal single-browser path.

`tool` is the exact caller-provided host tool command name and must be allowed by
runtime policy using that same command name. `input` must be JSON-serializable.
WP Codebox treats this as transport and evidence only; callers own the tool and
any external system behavior. The Playground browser-actions runtime validates
and policy-checks `callTool`; when the caller provides a matching host tool via
`RuntimeCreateSpec.hostTools`, Codebox executes it through the generic host-tool
transport and records the `wp-codebox/host-tool-result/v1` result inside a
redaction-required `wp-codebox/browser-tool-verifier-result/v1` artifact. When no
host-tool registry or matching tool is available, or runtime policy does not
allow the exact tool command, Codebox records stable `unsupported` verifier
evidence instead of executing the step. Raw input values and secrets are not
serialized into unsupported verifier artifacts. Polling fields are intentionally
not part of this narrow primitive yet; callers should model repeated checks
outside the browser script.

## Fixture Browser Auth Storage State

Hosts that need an authenticated browser session for a disposable WordPress
sandbox can use Codebox fixture auth storage-state helpers instead of baking
product-specific site identifiers into recipes. The helper contract is generic:
resolve or create a named WordPress fixture user inside the sandbox, mint
short-lived WordPress admin cookies for declared browser origins, and return a
Playwright-compatible `storageState` envelope.

The emitted PHP returns `wp-codebox/browser-auth-storage-state/v1`:

```json
{
  "schema": "wp-codebox/browser-auth-storage-state/v1",
  "kind": "wordpress-fixture-user-admin-auth",
  "user": {
    "id": 1,
    "username": "wp-codebox-fixture-admin",
    "email": "wp-codebox-fixture-admin@example.test",
    "role": "administrator",
    "created": true
  },
  "storageState": {
    "cookies": [],
    "origins": []
  }
}
```

Recipes can export that state as an artifact with the generic command:

```json
{
  "command": "wordpress.export-browser-storage-state",
  "args": [
    "browser-urls=http://127.0.0.1:9400,https://preview.example.test",
    "user-json={\"username\":\"fixture-admin\",\"role\":\"administrator\"}"
  ]
}
```

The command also accepts caller-produced state with `storage-state=<json>` or
`storage-state=@./state.json`. That value may be a raw Playwright
`storageState` object or the `wp-codebox/browser-auth-storage-state/v1` envelope
shown above, so product-specific PHP bootstrap code can stay outside WP Codebox
and hand the resulting generic browser state to the exporter.

The command returns `wp-codebox/browser-storage-state-export/v1` with
`artifacts.storageState` and `artifacts.summary`. The storage-state artifact is
the token-bearing Playwright JSON and is marked `redactionRequired` in
`artifactRefs`; the summary artifact and command output contain only
reviewer-safe metadata: schema/kind, user id/name/email/role/created flag,
cookie counts by host, origin count, and diagnostics. Product policy,
production identifiers, and cross-site account mapping stay outside WP Codebox.

`wordpress.browser-probe` and `wordpress.browser-actions` can import a reusable
storage state with `storage-state=<json>` or `storage-state=@./state.json`. The
value may be a raw Playwright `storageState` object or the
`wp-codebox/browser-auth-storage-state/v1` envelope shown above. WP Codebox passes
the state directly to a fresh Playwright context and records only redacted
provenance in browser summaries: source type, optional schema/kind, cookie count,
cookie hosts, origin count, and diagnostics. Cookie values and localStorage values
are never written to browser evidence artifacts.

Use one browser authentication source per command. `auth=wordpress-admin` creates
short-lived in-memory cookies from the disposable WordPress sandbox; `storage-state`
imports caller-provided reusable state. Supplying both is rejected with structured
storage-state diagnostics rather than silently preferring one source.

### Existing-Site Browser Targets

`wordpress.browser-probe` and `wordpress.browser-actions` accept
`site-url=<origin>` to drive an existing WordPress site instead of the
runtime's Playground server. With `site-url`, the Playground runtime is not
booted for that command, and artifact collection does not boot it either.
Navigation scope (`url=`, routed hosts, network allowlist) defaults to the
site origin. `site-url` must be an absolute `http(s)` URL without embedded
credentials; query strings and fragments are dropped.

```json
{
  "command": "wordpress.browser-probe",
  "args": [
    "site-url=https://staging.example.test",
    "auth=wordpress-login",
    "login-user=reviewer",
    "login-password-env=STAGING_REVIEWER_PASSWORD",
    "url=/wp-admin/",
    "capture=performance"
  ]
}
```

Authentication on an existing site uses either `storage-state` (above) or
`auth=wordpress-login`. `auth=wordpress-login` submits `wp-login.php` in the
browser with `login-user` and the password read from the environment variable
named by `login-password-env`. The password is never accepted inline
(`login-password=` is rejected) and is never written to artifacts, logs, or
summaries; the browser summary records only `auth.mode: "wordpress-login"`,
the login name, and cookie counts/hosts. `auth=wordpress-admin` needs PHP
access to the site and fails on existing sites with a structured
`unsupported-on-target` diagnostic. WordPress PHP diagnostics capture is also
only installed where Codebox owns the site's PHP runtime.

Existing-site evidence records the target in browser summaries:

```json
{ "target": { "kind": "existing-site", "origin": "https://staging.example.test/", "disposable": false } }
```

Playground-backed summaries are unchanged. Because existing sites are not
disposable, `wordpress.browser-actions` with `site-url` requires
`allow-mutation=true`.

Browser commands accept `capture=websocket` to write a generic
`browser-websocket` artifact. The artifact records safe connection metadata only:
redacted websocket URLs, open/close/error timestamps, frame counts, and aggregate
sent/received byte counts. Frame payloads are not written.

Browser commands accept `capture=cpu-profile` to record a V8 sampling CPU
profile over the CDP `Profiler` domain. Profiling starts before navigation
(`cpu-profile-interval=<microseconds>`, default `100`) and stops after the probe
wait and assertions (or after the last `wordpress.browser-actions` step). Two
artifacts are written, with every URL passed through the browser redaction
policy:

- `cpu-profile.cpuprofile` (`browser-cpu-profile`): the raw profile, loadable in
  the Chrome DevTools Performance panel.
- `cpu-profile-summary.json` (`browser-cpu-profile-summary`,
  `wp-codebox/browser-cpu-profile-summary/v1`): a deterministic digest with
  `totals` (`samples`, `profiledMs`, `jsMs`, `programMs`, `gcMs`, `idleMs`), the
  top self time by script URL (query strings stripped), the top self time by
  function (`name @ script:line`), and `windows` split by probe checkpoints
  (`after-navigation`, `after-script`, `after-duration`, or browser-actions steps).

The totals appear under `summary.cpuProfile` and are available to `metric`
assertions as `cpuProfile.<total>`, for example `assert=metric:cpuProfile.jsMs<=800`.
When such an assertion is present, the profiler stops before assertions run so
the totals are final. Commands without `capture=cpu-profile` open no profiler
session.

## Recipe Output Evidence

`recipe-run --json` returns `wp-codebox/recipe-run/v1`. Browser command sidecars
are promoted into `browserEvidence` so callers can discover stable evidence
without hardcoding artifact paths or parsing command stdout.

The same output includes `result`, a normalized
`wp-codebox/recipe-run-summary/v1` envelope for portable callers. It groups
common artifact refs, command stdout/stderr tails, run/runtime metadata, failure
phase and summary, and held-preview reviewer access. Consumers should prefer
`result` before scraping `latest-runtime.json`, `commands.jsonl`, command stdout,
or preview internals from the artifact bundle.

Each `browserEvidence` entry includes the workflow phase/index, command,
summary file, artifact file refs, summary payload, and `scriptResult` when the
browser command produced one. The same browser evidence is mirrored into
`latest-runtime.json` under the run artifact pointer.

When a browser command captures network evidence, WP Codebox writes the raw
`network.jsonl` stream and a derived `waterfall.json` artifact using the stable
`wp-codebox/browser-waterfall/v1` schema. The waterfall is HAR-style JSON with
redacted URLs, request/response status, resource type, sizes, and timing fields;
both files are registered as redaction-required browser artifacts and surfaced
through `browserEvidence.files`.

`--preview-hold-seconds <duration>` records held-preview lifecycle metadata in the
artifact bundle and returns after recipe work finishes. The cap defaults to 3600
seconds and can be raised by an operator with `WP_CODEBOX_PREVIEW_HOLD_MAX_SECONDS`
up to the hard 24-hour ceiling. Use
`--preview-hold-blocking` only for operator workflows that need the CLI process
to keep a live preview server open for the hold duration.

## Generic Host Command Primitive

Hosts that expose recipe/task runner commands through WP Codebox should use the
core `executeHostCommand()` primitive instead of hand-rolled process wrappers. It
runs one command without shell expansion, enforces allowed working-directory and
environment policy, times out long-running work, terminates the spawned process
group, samples process-tree RSS, and returns a structured result with:

- `failureClassification`: `none`, `timeout`, `non_zero_exit`, or `signal`.
- `commandSummary`: a compact command line for human diagnostics.
- Bounded `stdout` and `stderr` fields plus `outputTruncated`.
- `memorySamples` and `peakRssBytes` for runner watchdog evidence.
- Optional `artifacts.stdout`, `artifacts.stderr`, and `artifacts.summary` refs
  when `artifactsDirectory` is provided.

The summary artifact uses `wp-codebox/host-command-summary/v1`. Product-specific
orchestrators can wrap this primitive, but should keep WPCOM, CI-provider, and
deployment semantics outside the generic runner layer.

## WordPress PHPUnit Runtime

`wordpress.phpunit` is the lightweight WP Codebox equivalent of plugin PHPUnit
commands commonly run through `wp-env run ... vendor/bin/phpunit`. It boots a
disposable WordPress Playground runtime, mounts the tested plugin at
`/wordpress/wp-content/plugins/<plugin-slug>`, prepares the WordPress PHPUnit
contract, and captures command output in the artifact bundle.
A theme can be the component under test too; see
[Theme under test](#theme-under-test).

The runtime provides:

- `WP_TESTS_DIR` pointing at the configured WordPress tests library.
- `WP_TESTS_CONFIG_FILE_PATH` and `WP_PHPUNIT__TESTS_CONFIG` pointing at the
  generated `wp-tests-config.php`.
- An isolated SQLite test database via `DB_NAME=':memory:'` by default.
- A plugin working directory via `cwd=<sandbox path>`, matching the practical
  role of `wp-env run --env-cwd`.
- Structured diagnostics in the recipe artifact bundle, including the raw test
  result log collected from `/tmp/wp-codebox-phpunit-result.txt`.

`dependencyMounts` is the canonical PHPUnit builder input for plugins that need
the PHPUnit database during activation. Mount each dependency through
`inputs.extra_plugins` with `activate: false`, then provide its sandbox plugin
directory in `dependencyMounts`. In managed bootstrap mode, `wordpress.phpunit`
loads and activates those dependencies after the PHPUnit install stage has
created test tables and before test discovery and execution. Any dependency
`plugins_loaded` callbacks registered during that load are invoked once after
dependency activation.

Set `databaseType` to `mysql` when managed PHPUnit tests require MySQL semantics.
The builder provisions a disposable MySQL service, maps its canonical `DB_*`
outputs into the runtime, and writes those values into `wp-tests-config.php`.
An explicit MySQL declaration fails before tests if the runtime cannot provide
that service; WP Codebox never substitutes SQLite for it. Omitting
`databaseType` preserves the default SQLite behavior.

Use `recipe build phpunit` when generating recipes for plugin CI or offloaded lab
runners. In project bootstrap mode, the runner detects the PHPUnit version loaded
by the project's autoloader. PHPUnit 9.6, 10, 11, and 12 use the same recipe
arguments and structured result format.

Before a project-mode PHPUnit run, the runner executes `testsDir`'s
`includes/install.php` in a separate request against `wptests_` tables, the step
core's `includes/bootstrap.php` would run as a shell command. The project
bootstrap then loads with `WP_TESTS_SKIP_INSTALL=1`, so suites start from core's
test install state: plain permalinks (`permalink_structure` is `''`), flushed
rewrite rules, and the `example.org` test site. If `testsDir` has no
`includes/install.php`, the run uses the existing Playground site instead.

```json
{
  "pluginSlug": "woocommerce",
  "pluginSource": "../woocommerce/plugins/woocommerce",
  "databaseType": "mysql",
  "services": [
    {
      "id": "mysql",
      "kind": "mysql",
      "configuration": { "rootAuthentication": "empty-password" },
      "outputs": { "port": "TC_MYSQL_PORT" }
    }
  ],
  "cwd": "/wordpress/wp-content/plugins/woocommerce",
  "autoloadFile": "/wp-codebox-vendor/autoload.php",
  "testsDir": "/wp-codebox-vendor/wp-phpunit/wp-phpunit",
  "bootstrapMode": "project",
  "projectBootstrap": "tests/legacy/bootstrap.php",
  "phpunitArgs": ["--filter", "WC_Checkout_Test::test_checkout"]
}
```

```bash
npm run wp-codebox -- recipe build phpunit --options ./phpunit-options.json --output ./phpunit.recipe.json
npm run wp-codebox -- recipe-run --recipe ./phpunit.recipe.json --artifacts ./artifacts/phpunit --json
```

### Theme under test

Set the builder option `componentType` to `theme` to test a theme. The default
is `plugin`. `pluginSlug` and `pluginSource` then name the theme's directory and
source, and the theme is mounted at `/wordpress/wp-content/themes/<slug>`. The
default `cwd`, `testRoot` and `phpunitXml` follow it. Config, `--testsuite`,
`--filter`, `selectedTestFile` and `changedTestFiles` work as they do for plugins.
In a hand-written recipe, pass `component-type=theme` to `wordpress.phpunit`.

```json
{
  "componentType": "theme",
  "pluginSlug": "example-child",
  "pluginSource": "../example-child",
  "mounts": [
    { "source": "./harness/vendor", "target": "/wp-codebox-vendor", "mode": "readonly" },
    { "source": "../example-parent", "target": "/wordpress/wp-content/themes/example-parent" }
  ]
}
```

In managed bootstrap mode:

- Core's test install runs in a separate request, which ends by activating the
  theme with `switch_theme()`. The PHPUnit request then boots WordPress with the
  theme active, so WordPress loads `functions.php` once, in its normal place, and
  `after_setup_theme` and `init` each run once. `after_switch_theme` runs on that
  boot, as it does after a real activation.
- Plugins in `dependencyMounts` load before the theme. Their activation hooks and
  `plugins_loaded` callbacks run before the theme's `functions.php`.
- On multisite, the theme is network-enabled and active on the main site and on
  every site the tests create.
- A child theme needs its parent mounted under `/wordpress/wp-content/themes/`,
  as above. If the parent is missing, the run fails before any test with an error
  that names it.

In project bootstrap mode the theme is only mounted. The project's own bootstrap
must activate it.

## Stable Recipe-Builder API

Tools that need to generate WordPress bench or PHPUnit recipes without shelling
out to the CLI may import the supported recipe-builder module:

```js
import {
  buildWordPressBenchRecipe,
  buildWordPressPhpunitRecipe,
} from "@automattic/wp-codebox-core/recipe-builders"
```

The same subpath is exported by the root release package as
`wp-codebox-workspace/recipe-builders`, so callers can use one documented module
name for npm package installs and release-tarball installs without probing
`packages/runtime-core/dist/index.js` or other internal build paths. Local
checkout consumers should run `npm run build` first, then import the same
workspace package subpath through normal Node package resolution.

The CLI surface remains the stable process boundary for hosts that prefer JSON
over an in-process import:

```bash
wp-codebox recipe build phpunit --options ./phpunit-options.json --output ./phpunit.recipe.json
wp-codebox recipe build bench --options ./bench-options.json --output ./bench.recipe.json
wp-codebox recipe build generic-ability-runtime-run --options ./ability-runtime-options.json --output ./ability-runtime.recipe.json
```

All builders return `wp-codebox/workspace-recipe/v1` recipes. The generated
recipes should still be validated with `wp-codebox recipe validate` or
`wp-codebox recipe-run --dry-run` before execution in CI.

`generic-ability-runtime-run` is the stable preset for callers that need to run a
WordPress Ability in a disposable runtime with generic component/provider
contracts. The options JSON maps to `buildGenericAbilityRuntimeRunRecipe` and
accepts `abilityId`, optional `abilityInput`, `components`, `providerPlugins`,
`providerPluginPaths`, `runtimeOverlays`, `runtimeEnv`, `secretEnv`,
`toolPolicy`, `expectedResultSchema`, `mounts`, `runtimeStackMounts`,
`stagedFiles`, and `verifySteps`. The generated workflow invokes
`wordpress.ability` with runtime invocation metadata and, when
`expectedResultSchema` is supplied, `recipe-run --json` records the canonical
`wp-codebox/generic-ability-runtime-run-result/v1` command output with the
ability result and discovered `evidenceEnvelope`.

For monorepos such as WooCommerce, set `pluginSource` to the directory that
should appear as `wp-content/plugins/<plugin-slug>` and set `cwd` to the same
sandbox directory a `wp-env --env-cwd` command would use. Relative `cwd` values
resolve inside the mounted plugin directory.

## Browser Assertions

`wordpress.layout-sweep` is a product-neutral geometry sweep. Recipes pass `url`, `container-selector`, and `item-selector`. Optional args are `min-width`, `max-width`, `profile=quick|deep`, `seed`, `concurrency`, `timeout`, `scenarios`, and `accepted`. Scenarios are `sweep`, `history`, `storm`, `heights`, `drag`, plus perturbations `text-scale:<percent>`, `block-fonts`, `long-text:<ratio>`, and `dpr:<n>`. The default scenario list is `sweep,history,storm,heights`. Widths settle on two consecutive animation frames with identical geometry, without timers. Quick profile refines a 16px grid to the pixel at mode or finding changes and to 2px at height steps. `mode-property` (default `--layout-mode`) names the container custom property used to separate breakpoint bands.

Finding kinds are `overflow`, `leak`, `overlap`, `collapsed`, `tiny-text`, `distort`, `hscroll`, `jump`, `hysteresis`, `history`, `storm`, `unstable`, and `error`. `overlap` is new relative to the widest width in the same mode. `accepted` is a JSON array keyed by `kind`, `container`, and `item`; matching groups are reported with `suppressed: true`. Output schema is `wp-codebox/layout-sweep/v1`. Artifacts are `files/browser/layout-sweep/summary.json` and `files/browser/layout-sweep/findings.json`. Each grouped finding uses identity `kind + container + item` and includes scenarios, count, width range, worst magnitude, sample, and replay args so fuzz and regression tooling can compare groups across runs. Findings do not fail the command: `status` is `failed` when any group is unsuppressed, and consumers such as a fuzz gate apply pass/fail policy, as with `wordpress.visual-compare`. The same seed reproduces the same report.

`wordpress.visual-compare` preserves native animated-image behavior by default.
Set `animated-media=first-frame` to normalize supported animated images to a
static first-frame PNG before Chromium decodes them. Normalization is keyed only
by the SHA-256 digest of the image response, so identical bytes use the same
normalized frame regardless of URL, timing, or capture order; static images are
passed through unchanged. Each URL capture records the requested policy,
observed/normalized/failed/timeout counts, and bounded content and normalized-frame
SHA-256 evidence. Failure samples contain no image bytes and are bounded to 20
entries; inputs above 25 MiB and normalization work above 5 seconds are reported
explicitly rather than counted as normalized. Matrix entries accept either
`animatedMedia` or `animated-media`.

`wordpress.browser-probe` accepts repeated `assert=<assertion>` arguments.
Supported assertion forms are the current command contract:

- `exists:<selector>`
- `not-exists:<selector>`
- `visible:<selector>`
- `hidden:<selector>`
- `count:<selector><op><number>`
- `text:<selector> contains <text>`
- `attr:<selector>[name][=value]`
- `no-console-errors`
- `no-page-errors`
- `no-errors`
- `request-count-by-host:<host><op><number>`
- `request-count-by-type:<type><op><number>`
- `total-transfer-size<op><number>`
- metric budgets such as `lcp_ms<=2500`, `fcp_ms<=1800`,
  `ttfb_ms<=800`, and `nav_duration_ms<=5000`

Prefix an assertion with `advisory:` to record a failing assertion without
failing the command.

`wordpress.browser-actions` can assert over observations captured by prior action
steps with an `assertObservation` step. Supported observation assertions are:

- `no-console-errors`
- `no-page-errors`
- `request-count-by-host:<host><op><number>`
- `request-count-by-type:<type><op><number>`

Failed `assertObservation` steps are recorded in the action step records and
assertion summary, and they fail the browser-actions command.

Console error assertions exclude browser resource-load diagnostics only when
preview routing blocked the matching request. The assertion result reports the
excluded count and redacted URLs in `policyBlockedConsoleErrors`; the raw
console capture still includes the diagnostic. JavaScript console errors and
failed loads on allowed hosts still count.

```json
{
  "command": "wordpress.browser-actions",
  "args": [
    "url=/",
    "steps-json=[{\"kind\":\"waitFor\",\"waitFor\":\"networkidle\"},{\"kind\":\"assertObservation\",\"assertion\":\"request-count-by-host:example.test<=2\"},{\"kind\":\"assertObservation\",\"assertion\":\"no-console-errors\"}]"
  ]
}
```

Do not use `assert=script:passed equals true`. That syntax is not supported by
the current WP Codebox browser assertion contract. Use `wordpress.browser-actions`
with an `evaluate` step and `assert` value when a page script must prove state:

```json
{
  "command": "wordpress.browser-actions",
  "args": [
    "url=/wp-admin/tools.php?page=my-plugin",
    "steps-json=[{\"kind\":\"evaluate\",\"expression\":\"window.myPluginReady === true\",\"assert\":true}]"
  ]
}
```

Recipes that use a browser-actions `evaluate` step require the runtime policy to
allow `wordpress.browser-actions.evaluate` in addition to
`wordpress.browser-actions`.

## Keeping Examples Current

When editing docs or example recipes:

- Prefer generated schema output over hand-written field lists.
- Run `recipe validate` against every recipe changed.
- Run `recipe-run --dry-run --json` when changing mounts, workspaces,
  `extra_plugins`, secrets, or workflow args.
- Keep product-specific orchestration, scoring, PR creation, and deployment out
  of recipes. Parent control planes own those behaviors.
