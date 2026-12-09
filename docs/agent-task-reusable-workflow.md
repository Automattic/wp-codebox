# Agent Task Reusable Workflow

WP Codebox publishes a reusable GitHub Actions workflow for generic agent tasks:

```yaml
jobs:
  run-agent-task:
    uses: Automattic/wp-codebox/.github/workflows/run-agent-task.yml@v0.12.3
    with:
      wp_codebox_release_ref: v0.12.3
      external_package_source: '{"repository":"OWNER/agent-packages","revision":"0123456789abcdef0123456789abcdef01234567","path":"agents/example.agent.json","digest":"sha256-bytes-v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}'
      target_repo: Automattic/example-target
      prompt: Refresh the configured surface from source evidence.
      writable_paths: README.md,docs/**
      runner_workspace: '{"enabled":true,"repo":"Automattic/example-target"}'
      validation_dependencies: npm ci
      verification_commands: '[{"command":"npm test","description":"Run checks","artifact":{"name":"test_report","type":"TestReport","path":"test-report.json"}}]'
      drift_checks: '["git diff --exit-code"]'
      artifact_declarations: '[{"name":"test_report","type":"TestReport","direction":"output","contentType":"application/json"}]'
      success_requires_pr: true
      access_token_repos: Automattic/example-target
      allowed_repos: '["Automattic/example-target"]'
      output_projections: '{"pr_url":{"path":"outputs.artifact_result.result.outputs.runner_workspace_publication.pull_request.url","required":false}}'
    secrets:
      EXTERNAL_PACKAGE_SOURCE_POLICY: ${{ secrets.EXTERNAL_PACKAGE_SOURCE_POLICY }}
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

The workflow checks out the target workspace, fetches and imports the selected
public native package, invokes the package-declared agent through the native chat path, runs declared commands
in a credential-free verification environment, and returns actual runtime and
publication data.

## Helper Revision

By default, callers invoke the reusable workflow from an exact WP Codebox release tag
and pass that same tag as `wp_codebox_release_ref`. For example, callers use
`Automattic/wp-codebox/.github/workflows/run-agent-task.yml@v0.12.3` together
with `wp_codebox_release_ref: v0.12.3`. The accepted format is exactly
`vX.Y.Z`; branches, commit SHAs, moving major tags, prereleases, and arbitrary
refs are rejected for the packaged release.

The workflow requires `wp_codebox_release_ref` to be an exact release tag. An
accepted workflow commit may also pass the same full SHA as `wp_codebox_workflow_ref`
to execute helper changes independently of packaged runtime assets. When omitted,
the helper ref defaults to the release tag. The workflow checks helpers out from
`Automattic/wp-codebox`, verifies the checked-out commit equals the selected helper
revision, and verifies the checked-out `package.json` version equals the requested
release tag without its `v` prefix. The
caller cannot select a different helper repository. GitHub nested workflows
expose the caller's `github.workflow_ref`, and the running workflow cannot
introspect its own `uses:` ref, so helper selection relies on the required input
and verified checkout rather than that caller context.

This release-coherence contract fixes [#1759](https://github.com/Automattic/wp-codebox/issues/1759).

## Inputs

- `wp_codebox_release_ref`: required exact immutable WP Codebox release tag in `vX.Y.Z` form.
- `wp_codebox_workflow_ref`: optional full immutable helper commit SHA. It defaults to `wp_codebox_release_ref` for existing callers.
- `external_package_source`: immutable descriptor with `repository`, full commit `revision`, one package-relative `.agent.json` `path`, and `digest`. Packages are supported only from publicly accessible Git repositories, fetched without credentials from `<host>/OWNER/REPOSITORY.git`, where `<host>` comes from the policy entry and defaults to `https://github.com` (also on GitHub Enterprise Server runs). `digest` is exactly `sha256-bytes-v1:<lowercase-sha256>` over the raw file bytes; filenames and JSON content are UTF-8-safe and are not normalized before hashing.
- `EXTERNAL_PACKAGE_SOURCE_POLICY`: required reusable-workflow secret, supplied by the caller's operator-controlled secret configuration. Its strict version 1 JSON shape is `{"version":1,"repositories":{"owner/repository":["agents/example.agent.json"]}}`. Every entry is an exact standalone `.agent.json` path. A repository entry may instead be an object `{"host":"https://github.example.com","paths":["agents/example.agent.json"]}` to fetch from another HTTPS Git host; `host` must be a bare HTTPS origin and defaults to `https://github.com`. `runtime_sources` entries accept the same object form. The policy is validated in runner memory, is never part of task input, and is not uploaded.

`runtime_sources` is an optional versioned JSON array for immutable public runtime dependencies. Git descriptors declare `version: 1`, `role` (`component`, `provider_plugin`, or `bundled_library`), `repository`, a full 40-character `revision`, exact directory `path`, optional `sha256-git-archive-v1` digest, and role metadata. Every provider-plugin descriptor must declare `metadata.providers` as a sorted, lowercase, duplicate-free non-empty provider allowlist. The selected non-empty provider/model must be in that allowlist, and the model is passed only with that selected provider to the runtime package turn. Component and provider descriptors may instead declare `source: {"type":"https_zip","url":"https://...","sha256":"<64 lowercase hex>","archive_root":"plugin-directory"}`. The operator-controlled policy separately authorizes Git sources with `runtime_sources` and exact ZIP URLs with `runtime_artifacts`, for example `{"version":1,"repositories":{},"runtime_artifacts":[{"url":"https://downloads.wordpress.org/plugin/example.zip","sha256":"<64 lowercase hex>"}]}`. Every exact `runtime_artifacts` URL requires `sha256`; the descriptor digest must exactly equal that trusted policy digest, so callers cannot authorize mutable current bytes. ZIP downloads require HTTPS, an exact allowlisted URL, a matching descriptor digest, bounded transfer and extraction sizes, and redirects only to another allowlisted URL on the original host. The runner verifies the digest before extraction; rejects traversal, symlink, special-file, encrypted, ZIP64, oversized, and multi-root archives; stages under a private temp root outside the workspace and artifacts; removes the staging root after execution; and strips private materialization paths using the exact `mkdtemp` root handed from the executor as an ephemeral step output before scanning staged files for leaks. Runtime source descriptors lower into existing component, provider plugin, and runtime overlay inputs; artifacts retain provenance only.
- `target_repo`: `OWNER/REPO` target repository.
- `prompt`, `writable_paths`, provider/model, `max_turns`, `time_budget_ms`, callback data, and artifact declarations: native task inputs.
- `runner_workspace`: JSON runner-workspace publication request owned by the package.
- `product_site`: optional JSON read-only product site, `{ "blueprint": {...}, "plugins": ["path/to/plugin"], "start_url": "/", "login_role": "subscriber" }`. Empty (the default) leaves the run unchanged. When set, the workflow installs Playwright Chromium, the runner boots the site from the Playground `blueprint` with each plugin directory (relative to the target workspace, or `{path, slug, activate}`) mounted read-only and activated, and tears it down after the agent turn. The agent gets one extra tool, `product_page_view({ path })`, which loads a site-relative path in Chromium and returns the title, bounded visible text, heading outline, links/buttons/form labels, and the artifact path of a PNG screenshot staged under `product-site/screenshots/`. Navigation is GET-only: non-GET requests, form submissions, and requests to other origins are blocked, and the only credential is an optional fixture user with the declared `login_role`. Set `"interactive": true` to explicitly grant interactive verbs: `product_page_view` then also accepts `steps` (up to 10 `wordpress.browser-actions` steps such as `click`, `press`, `hover`, `scroll`, `back`, `forward`, `reload`, `waitFor`, `screenshot`) that run in the same persistent browser, so clicks and history carry over between calls. Mutating steps (`fill`, `type`, `select`, `drag`) and `evaluate` stay refused, and the network stays GET-only. The viewer is a generic browser session (see `browser-session` in [CLI reference](cli-reference.md#browser-session)); at teardown its step ledger, replayable `steps.json`, and network-policy summary are written under `product-site/session/`.
- `validation_dependencies`: optional shell command that installs validation dependencies in the target workspace.
- `verification_commands` and `drift_checks`: JSON arrays of non-empty command strings or `{command, description}` objects. Every entry runs and must pass. An object may declare one output as `artifact: {name, type, path}`. All three artifact fields are required, `path` is relative to `.codebox/agent-task-artifacts`, and the exact name/type pair must also be an output in `artifact_declarations`. After an exit-zero command, the workflow accepts only an existing regular UTF-8 file of at most 4 MiB without path traversal or symlinks. It adds a canonical `wp-codebox/typed-artifact/v1` reference to that verification record so declared-artifact upload staging collects the file. Artifact validation fails that verification before publication; failed commands never accept an artifact. Strings and command/description-only objects retain their existing behavior.
- `success_requires_pr`: require a successful, published runner-workspace pull request for `target_repo`.
- `access_token_repos`: comma-separated repositories available to the supplied access token.
- `allowed_repos`: JSON repository allowlist. It and `access_token_repos` must explicitly include `target_repo`.
- `expected_artifacts`: JSON allowlist and collection metadata. Required runtime artifacts are derived only from `artifact_declarations` entries with `required: true` and must be declared output artifacts.
- `runner_labels`: JSON array string of runner labels passed to `runs-on` through `fromJSON`. Defaults to `["ubuntu-latest"]`; GitHub Enterprise Server callers pass their self-hosted labels, for example `'["self-hosted", "linux"]'`.
- `egress_allowlist`: comma-separated outbound host allowlist for runners that enforce deny-by-default egress. When non-empty it is exported as job env `SECEX_EGRESS_RULES`; when empty (the default) the variable is not set.
- `output_projections`: JSON object mapping output names to dot-delimited paths in the native result. A string value remains a required projection for compatibility. A descriptor value has the exact shape `{ "path": "result.path", "required": false }`; unresolved optional projections are omitted, while unresolved required projections fail the run. Each evaluated projection and the combined projection object must serialize to 8,192 bytes or less. Oversized projections fail before success with `wp-codebox.agent-task.output-projection-too-large`; declare an artifact and project its artifact-relative reference instead.

## Access And Publication

The workflow resolves one token for target checkout, native execution, and upload
redaction, in this order: optional `ACCESS_TOKEN`, a minted GitHub App installation
token, then the caller's built-in `github.token` as `GITHUB_TOKEN`. To mint inside
this job, pass both optional secrets `ACCESS_APP_ID` (GitHub App ID) and
`ACCESS_APP_PRIVATE_KEY` (its private key) in the reusable workflow caller's
`secrets:` mapping. Exactly one app secret is an error, even with `ACCESS_TOKEN`.
When `ACCESS_TOKEN` is set, it wins and no app token is minted.

Install the app on the target repositories with contents and pull-request write
permissions. The mint step scopes the token to the owner of `target_repo`, the
target repository name, and any `access_token_repos` entries under that same owner
(case-insensitive); entries under other owners are not requested. App installation
tokens last 1 hour, longer than the default `time_budget_ms` of 600000 (10 minutes);
they are not refreshed during a run. App-authored PRs can trigger `pull_request`
workflows, unlike PRs opened with the caller token.

For a target equal to the caller repository, neither explicit credential is
required. For a target in another repository, `ACCESS_TOKEN` or both app secrets
are required, and the target must be scoped by both `access_token_repos` and
`allowed_repos`. The caller token is never inferred to have cross-repository access. The effective token is not serialized into task
input, result, or artifact data. GitHub runner tools
receive the normalized `allowed_repos` policy explicitly through the runtime and
fail closed for every PR, issue, and comment operation outside that set. The
checkout does not persist credentials. Verification, dependency, and drift
commands run with a clean environment that excludes provider and GitHub secrets.
Known secret values are redacted before result or artifact persistence; captured
stdout/stderr is capped at 32 KiB and workflow outputs at 8,192 bytes.

`EXTERNAL_PACKAGE_SOURCE_POLICY` is treated as a secret even when it contains
only repository and path metadata. It is redacted from runner output, excluded
from task requests, runtime input, results, and upload artifacts, and is never
passed to the agent. The selected descriptor is authorized against this policy
both before persistence and immediately before host materialization.

The source fetch receives no repository, publication, provider, or GitHub token.
Public package bytes are verified against the immutable descriptor, encoded in
the normal in-memory runtime recipe, and decoded inside Playground. The runtime
re-hashes raw bytes, validates the canonical flat package contract
(`schema_version: 1`, `bundle_slug`, and exactly one authoritative
`agent.agent_slug`), canonically imports it, verifies
that exact slug registered, and passes it explicitly as the `agent` input to
`agents/chat`. The descriptor and caller cannot select a different identity.
Only `{slug}` is carried in task metadata. The importer-only temporary
`.agent.json` is removed in a `try/finally` before resolving agent tools. No
package file is mounted into or visible from the agent workspace.

## Runtime Coverage

The repository's native-loop and PHP runtime-package tests execute generated
PHP with narrow WordPress and native agent-registry shims. The non-skippable
deterministic WordPress Playground end-to-end test additionally boots the
agent registry and OpenAI provider path with a local HTTP interceptor. Its
three-turn fixture reads and edits a seeded sandbox workspace, verifies
provider tool outputs, and captures the canonical changed-files manifest and
patch without network access or provider billing.

To run the optional cross-repository package coverage, use a Docs Agent checkout
pinned to commit `3da1b8076359db9bf9f4ee7dadcc3932c080ed71`, which contains
`technical-docs-maintenance-agent.agent.json`:

```sh
DOCS_AGENT_DIR=/path/to/docs-agent npm run test:external-native-package-materialization
DOCS_AGENT_DIR=/path/to/docs-agent npm run test:agent-no-data-machine-loop
```

When `success_requires_pr` is true, success requires the canonical
`wp-codebox/runner-workspace-publication-result/v1` result with `success: true`,
`status: published`, and a GitHub pull-request URL for `target_repo`.
WP Codebox then resolves that pull request through the GitHub API with the
runner token, so a fabricated publication result cannot satisfy the gate.
Publication results record the effective head branch and resolved base SHA. An
existing branch is extended only for an exact open pull request that descends
from that base; otherwise publication reuses a still-open PR from an earlier
base-SHA-suffixed fresh branch, or starts a new base-SHA-suffixed fresh branch.

### Publication branch, title, and body

`runner_workspace` controls what the published pull request looks like:

- `branch` (alias `head_branch`): the head branch, used **exactly as given**.
  The workload id is never appended to it.
- `branch_prefix`: used only when `branch` is absent. The head is
  `branch_prefix` + run id (`run_id`, else `workload_id`). The two are joined
  with `-` unless the prefix already ends in `/`, `-`, `_`, or `.`. The default
  prefix is `wp-codebox/agent-task/`.
- Fresh-branch rule: if the head branch exists but has no exact open pull request
  for the base, publication first looks for an open pull request in the same
  repository and base whose head is `<head>-<12 hex>` (left by an earlier
  fresh-branch publication). If one exists, the most recently updated one is
  reused: its branch is extended, or replaced by a commit on the current base
  when stale, and the pull request is kept
  ([#2659](https://github.com/Automattic/wp-codebox/issues/2659)). Only when
  there is none does publication use `<head>-<base-sha-12>` instead. The suffix
  is added once, to whichever head the rules above produced, so a stable
  `branch` keeps one canonical pull request across runs.
- `title`: pull request title. Defaults to `workload_label`. Set it; generic
  labels such as "Run Docs Agent" make poor PR titles.
- `commit_message`: commit message. Defaults to `workload_label`.
- `body`: pull request body. WP Codebox appends a `### Changed files (N)` list
  of the published paths, marking deletions, when it opens the pull request.

Before v0.33.7 the head was always `branch_prefix` + workload id with no
separator, so a caller passing its branch as the prefix got names such as
`docs-agent/upkeepdocs-agent-user-maintenance`
([#2591](https://github.com/Automattic/wp-codebox/issues/2591)).

## Outputs

- `job_status`: normalized terminal status.
- `transcript_json`: transcript artifact references when available.
- `transcript_summary`: short transcript label.
- `engine_data_json`: actual runtime output object.
- `projected_outputs_json`: evaluated values from `output_projections`.
- `credential_mode`: redacted credential source classification.
- `declared_artifacts_json`: accepted typed artifact declarations.

Every structured workflow output is serialized as complete JSON. When a
system-owned structured value exceeds 8,192 bytes, its workflow output becomes a
`wp-codebox/workflow-output-reference/v1` object with an artifact-relative path,
byte count, and SHA-256; the canonical JSON is collected from
`.codebox/agent-task-artifacts/workflow-outputs/`. The workflow result records
these references in `workflow_output_artifacts`. User-declared projections are
validated instead of truncated, so a success result never omits or corrupts a
projection.

The result artifact includes the executable task input, normalized runtime
result, evaluated projections, verification records, and runner-owned
publication result. A single canonical `codebox-transcript` ref from the
normalized runtime result is handled independently of package declarations at
`.codebox/agent-task-artifacts/transcript.json`. Missing canonical evidence is
recorded as unavailable. Present evidence is verified against its normalized
digest when supplied, then converted from `wp-codebox/agent-transcript/v1` into
a compact `wp-codebox/reviewer-agent-transcript/v1` projection. The projection
records verified source and output digests in `exclusions.json`, retains bounded
diagnostic tool and model data, and excludes raw stdout, source trees, secrets,
private paths, setup stacks, and package payloads. Runtime input, result, and diagnostics are uploaded from
`workspace/.codebox/` with `if: always()`, including execution failures. A request
artifact alone is not a successful task result.

## GitHub Enterprise Server

The workflow runs on GitHub Enterprise Server (GHES) as well as github.com:

- Web and API URLs for the target repository come from the runner context
  (`github.server_url` / `GITHUB_SERVER_URL` and `github.api_url` /
  `GITHUB_API_URL`): runner-workspace publication calls `${GITHUB_API_URL}/repos/...`,
  a published pull request must be `${GITHUB_SERVER_URL}/OWNER/REPO/pull/N`, and
  pull-request validation points `gh` at the GHES host (`GH_HOST`,
  `GH_ENTERPRISE_TOKEN`). Target and helper checkouts use `actions/checkout`,
  which also follows `github.server_url`, so `Automattic/wp-codebox` must be
  mirrored on the instance.
- External package and runtime sources stay on `https://github.com` unless the
  policy entry names another `host`, so a GHES run can still fetch public
  github.com packages.
- Every `uses:` reference is pinned to a full commit SHA with a version comment,
  because GHES instances that enforce SHA pinning fail tag refs at startup.
- `actions/upload-artifact` v4+ is not supported on GHES. When
  `github.server_url` is not `https://github.com`, the request and result
  uploads use `actions/upload-artifact` v3.2.2-node20 instead of v4.
- Use `runner_labels` to select self-hosted runners and `egress_allowlist` to
  declare outbound hosts on runners with deny-by-default egress. These runners
  need egress to the model provider API, npm, and any package or runtime source
  hosts.

When `runner_labels` and `egress_allowlist` are omitted, github.com callers get
the same runner (`ubuntu-latest`), job environment, and upload action as before.

## Interface Contract

[`contracts/run-agent-task-reusable-workflow-interface.v1.json`](../contracts/run-agent-task-reusable-workflow-interface.v1.json)
is the producer-owned, machine-readable `wp-codebox/reusable-workflow-interface/v1`
fixture. It records every declared input's required/type/default behavior, every
secret's required behavior, and every workflow output expression.

The offline validator reads only the checkout's fixture and
`.github/workflows/run-agent-task.yml`; it makes no network calls. External
consumers can contract-test a checked-out version with:

```sh
WP_CODEBOX_DIR=/path/to/wp-codebox npm --prefix /path/to/wp-codebox run test:agent-task-workflow-interface
```

Update the workflow declaration and fixture together when intentionally changing
this interface. The contract test rejects either addition, removal, or changed
input, secret, or output expectation.

## Compatibility

This public-only v1 interface removes support for confidential or private package
bytes and removes the previously exposed `external_package_allowed_repositories`,
`external_package_allowed_paths`, `runner_recipe`, `context_repositories`,
`workspace_contract_checks`, `actions_artifact_downloads`,
`success_completion_outcomes`, `step_budget`, and `tool_results_key` inputs.
They were serialized without a generic WP Codebox execution primitive, so
retaining them would have presented inert data as a supported contract. Callers
must migrate checks to executable `validation_dependencies`,
`verification_commands`, or `drift_checks`; context and artifact preparation
remain caller-workflow responsibilities. This is an intentional exposed-workflow breaking change.

`wp_codebox_release_ref` is a required v1 input. Existing callers must switch
their `uses:` reference from a branch or other ref to an exact release tag and
pass that exact release tag through this input. Consumer contract tests can
compare both values where the caller workflow is available; the reusable
workflow itself cannot inspect the caller's `uses:` declaration at runtime.

## Upload safety limits

The reusable workflow stages every uploaded file through a fail-closed policy. Only regular UTF-8 files of 4 MiB or less are uploaded, after configured secret values are redacted. The one binary exception is `product_site` screenshots: regular, non-symlink PNG files named `product-site/screenshots/page-NNN.png` of 4 MiB or less are copied byte-for-byte after their PNG signature is verified. Symlinks, special files, binary files, and files larger than 4 MiB are excluded from the upload staging directory. This applies to task artifacts and workflow request, input, and result files.

Native task execution, validation-dependency installation, verification, drift checks, and GitHub pull-request validation retain at most 32 KiB from each stdout and stderr stream while continuing to drain both streams. Command results expose `stdout_truncated` and `stderr_truncated` when retained output is incomplete. Native `agent-task-run` structured output is instead read from a controlled `.codebox/native-agent-task-result.json` file outside the agent-writable target checkout. The executor accepts only a regular, non-symlink JSON file up to 1 MiB with the required result schemas, rejects configured secret values, redacts the accepted record before persistence, and removes the transient native result file after reading it.
