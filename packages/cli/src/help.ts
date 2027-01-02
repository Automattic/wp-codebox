import { listCliRecipeCommandDefinitions } from "./runtime-backends.js"

export function printHelp(): void {
  const recipeCommandIds = listCliRecipeCommandDefinitions().map((command) => command.id)

  console.log(`Usage:
  wp-codebox version
  wp-codebox commands [--json]
  wp-codebox runtime descriptor [--json]
  wp-codebox schema recipe [--json]
  wp-codebox doctor [--json] [--fix] [--archive-root <dir>] [--run-registry <dir>] [--stale-after-seconds <n>] [--temp-scan-limit <n>] [--temp-usage-entry-limit <n>]
  wp-codebox cleanup [--json] [--archive-root <dir>] [--run-registry <dir>] [--stale-after-seconds <n>] [--temp-scan-limit <n>] [--temp-usage-entry-limit <n>]
  wp-codebox workspace-policy check --workspace-root <path> --writable-root <path> [options]
  wp-codebox recipe build phpunit|bench|template|generic-ability-runtime-run|runtime-package-run --options <path> [--output <path>]
  wp-codebox recipe validate --recipe <path> [--policy <json|file>] [--json]
  wp-codebox bench matrix --matrix <path> [--recipe <path>] [--artifacts <dir>] [--json]
  wp-codebox bench summarize (--input <recipe-run.json>|--bundle <dir>) [--json]
  wp-codebox bench compare --baseline <recipe-run.json> --candidate <recipe-run.json> [--json]
  wp-codebox artifacts verify --bundle <dir> [--json]
  wp-codebox artifacts apply-preflight --bundle <dir> --approved-file <path> [--json]
  wp-codebox artifacts browser-metrics --bundle <dir> [--json]
  wp-codebox artifacts diagnostics --input <json> [--source <id>] [--stage <id>] [--observation-type <id>] [--ref <path[:kind]>] [--json]
  wp-codebox artifacts transfer-verify --bundle <dir> [--private-host-pattern <host>] [--json]
  wp-codebox artifacts transfer-probes --bundle <dir> [--json]
  wp-codebox artifacts discover-partial --artifacts <dir> [--session-id <id>] [--started-at <iso>] [--finished-at <iso>] [--json]
  wp-codebox artifacts benchmark --bundle <dir> [--scenario-id <id>] [--extract-to <dir>] [--json]
  wp-codebox artifacts bench-results --bundle <dir> [--json]
  wp-codebox artifacts bench-compare --baseline-bundle <dir> --candidate-bundle <dir> [--json]
  wp-codebox runs status --registry <dir> --run-id <id> [--json]
  wp-codebox runs artifacts --registry <dir> --run-id <id> [--json]
  wp-codebox runs cancel --registry <dir> --run-id <id> [--reason <text>] [--json]
  wp-codebox video compose (--artifacts <dir>|--video <path> --timeline <path>) --spec <path> --out <dir> [--logo <file>] [--json]
  wp-codebox video render (--artifacts <dir>|--summary <file> --steps <file> [--artifact-root <dir>]) --output <file.mp4> [--trim-loads [--load-keep-ms N] [--click-lead-ms N]] [--output-size WxH] [--fps N] [--max-seconds N] [--cover-marker NAME] [--stills] [--json]
  wp-codebox browser-session open (--site-url <url> [--serve-command <json-argv>]|--playground [--wp <ver>] [--php <ver>] [--blueprint <file>]) [--url <path>] [--artifacts <dir>] [--registry <dir>] [--session-id <id>] [--idle-ttl <dur>] [--max-lifetime <dur>] [--capture <list>]... [--initiator-ignore <pattern>]... [--capture-failed-bodies] [--capture-body-url <glob|/regex/>]... [--cursor] [--video-format webm|mp4] [--video-size <WxH>] [--video-max-duration <dur>] [--video-max-bytes <bytes>] [--read-only] [--allow-input] [--allow-mutation] [--request-rules <file>] [--allow-evaluate] [--deny-api-request] [--arg key=value]... [--json]
  wp-codebox browser-session act (--registry <dir> --session-id <id>|--session-file <path>) (--steps-json <json>|--steps-file <path>) [--navigate-host <host>]... [--allow-host <host>]... [--screenshot] [--json]
  wp-codebox browser-session observe (--registry <dir> --session-id <id>|--session-file <path>) [--navigate-host <host>]... [--allow-host <host>]... [--screenshot] [--json]
  wp-codebox browser-session take <open flags including --capture video> --steps-file <file.json> [--json]
  wp-codebox browser-session steps (--registry <dir> --session-id <id>|--session-file <path>) [--json]
  wp-codebox browser-session describe [--json]
  wp-codebox browser-session status (--registry <dir> --session-id <id>|--session-file <path>) [--json]
  wp-codebox browser-session network (--registry <dir> --session-id <id>|--session-file <path>) [--since <seq>] [--url-contains <text>] [--failed-only] [--limit <n>] [--json]
  wp-codebox browser-session close (--registry <dir> --session-id <id>|--session-file <path>) [--json]
  wp-codebox preview-lease status (--registry <dir> --lease-id <id>|--lease-file <path>) [--json]
  wp-codebox preview-lease release (--registry <dir> --lease-id <id>|--lease-file <path>) [--json]
  wp-codebox target provision [--id <id>] [--kind <kind>] [--workspace-root <dir>] [--json]
  wp-codebox run-fuzz-suite --input-file <path> [--format=json] [--dry-run] [--runner-mode=simple|runtime-backed]
  wp-codebox adversarial run --recipe <path> [recipe-run options]
  wp-codebox adversarial replay --recipe <path> --replay <path> [recipe-run options]
  wp-codebox fuzz-minimize-case --input-file <path> [--format=json] [--dry-run]
  wp-codebox run-wordpress-workload --input-file <path> [--format=json] [--dry-run]
  wp-codebox wordpress-source [--wp <version-query>] [--json]
  wp-codebox run-agent-task --input-file <path> [--json] [--preview-hold-seconds <n>] [--preview-hold-blocking] [--preview-port <port>] [--preview-bind <host>] [--preview-public-url <url>] [--preview-lease-json <json>]
  wp-codebox agent-task-run --input-file <path> [--json] [--result-file <path>] [--preview-hold-seconds <n>] [--preview-hold-blocking] [--preview-port <port>] [--preview-bind <host>] [--preview-public-url <url>] [--preview-lease-json <json>]
  wp-codebox validate-blueprint --blueprint <json|file> [options]
  wp-codebox materialize-replay-package --snapshot <path> --output <dir> [--snapshot-ref <ref>] [--json]
  wp-codebox recipe-run --recipe <path> [options]
  wp-codebox boot [--mount <host>:<vfs>] [options]
  wp-codebox run --mount <host>:<vfs> --command <id> [options]

Options:
  --recipe <path>     Workspace recipe JSON file for recipe-run or recipe validate.
  --options <path>    Recipe builder options JSON file for recipe build.
  --output <path>     Recipe build/run output JSON path, or materialize-replay-package output directory.
  --input-file <path> Input JSON for public workload/fuzz commands or agent-task-run.
  --result-file <path> Atomically write the final agent-task-run JSON result to a caller-owned file.
  --format=json       Emit machine-readable JSON; accepted by public workload/fuzz commands.
  --preview-hold-seconds <n>
                    Keep preview runtimes alive after run-agent-task/agent-task-run/recipe-run.
                    Max 3600s by default; operators may raise the cap with WP_CODEBOX_PREVIEW_HOLD_MAX_SECONDS.
  --preview-hold-blocking
                    Block before releasing held previews after run-agent-task/agent-task-run/recipe-run.
  --preview-port <port>
                    Fixed local preview proxy port for run-agent-task/agent-task-run/recipe-run.
  --preview-bind <host>
                    Bind host or IP for a fixed preview proxy port. Requires --preview-port.
  --preview-public-url <url>
                    Public preview URL passed through to run-agent-task/agent-task-run/recipe-run.
  --preview-lease-json <json>
                    wp-codebox/preview-lease/v1 envelope to report for external preview handoff metadata.
  --bundle <dir>      Artifact bundle directory for artifact verification/probe commands.
  --source <id>       Default source for artifacts diagnostics normalization.
  --stage <id>        Default stage for artifacts diagnostics normalization.
  --observation-type <id>
                       Default observation type for artifacts diagnostics normalization.
  --ref <path[:kind]> Default artifact diagnostic reference. Repeatable.
  --approved-file <path>
                       Changed file approved for artifacts apply-preflight. Repeatable.
  --approved-files <paths>
                        Comma-separated changed files approved for artifacts apply-preflight.
  --private-host-pattern <host>
                       Host pattern treated as private reviewer evidence for transfer-verify.
                       Repeatable; supports exact hosts and *.suffix patterns. Can also be set with
                       WP_CODEBOX_TRANSFER_PROOF_PRIVATE_HOSTS.
  --scenario-id <id>  Filter benchmark artifact refs to one scenario.
  --extract-to <dir>  Copy listed benchmark artifact refs to a directory.
  --input <path>      Saved recipe-run JSON output for benchmark summarization.
  --matrix <path>     Benchmark recipe matrix JSON file for bench matrix.
  --baseline <path>
                        Saved baseline recipe-run JSON for benchmark comparison.
  --candidate <path>
                        Saved candidate recipe-run JSON for benchmark comparison.
  --baseline-bundle <dir>
                       Baseline artifact bundle directory for benchmark comparison.
  --candidate-bundle <dir>
                       Candidate artifact bundle directory for benchmark comparison.
  --baseline-index <n>
                       Benchmark envelope index to compare when a source has multiple results.
  --candidate-index <n>
                       Benchmark envelope index to compare when a source has multiple results.
  --artifacts <dir>   Artifact root directory. Also accepted by artifacts verify.
  --session-id <id>   Prefer partial artifact directories matching this sandbox/session id.
  --started-at <iso>  Lower timestamp bound for partial artifact discovery.
  --finished-at <iso> Upper timestamp bound for partial artifact discovery.
  --run-registry <dir>
                       Durable run registry directory for recipe-run.
  --registry <dir>    Durable run registry directory for runs lookup commands.
  --run-id <id>       Run ID for runs lookup commands.
  --session-file <path>
                       Browser session record written by browser-session open.
  --serve-command <json-argv>
                       browser-session open: launch a local app without a shell (loopback --site-url only).
  --serve-ready-url <url>
                       Loopback HTTP(S) readiness probe; defaults to --site-url. Any status below 500 is ready.
  --serve-ready-timeout-ms <ms>
                       App readiness timeout (default 60000). Server output is captured in serve.log.
  --serve-cwd <dir>     Working directory for the app server.
  --serve-env KEY=VALUE
                       Repeatable environment overrides for the app server.
  --steps-json <json>  browser-session act steps (wordpress.browser-actions vocabulary, at most 10).
  --request-rules <file>
                       browser-session wp-codebox/browser-request-rules/v1 file; narrows --allow-mutation per request.
  --idle-ttl <dur>     browser-session idle timeout (e.g. 5m). --max-lifetime bounds total lifetime (e.g. 30m).
  --capture <list>    browser-session open: video, network, performance, cpu-profile, initiators, php-profile (comma-separated, repeatable). Off by default.
  --php-profile-dir <dir>
                       With --capture php-profile: absolute must-use plugins directory of the local WordPress site to
                       profile (repeatable). The last segment may be *, and the directory may appear later.
  --options-json <json>
                       browser-session open: options by name, as browser-session describe lists them.
  --site-certificate <file>
                       browser-session open: PEM certificate of a local https --site-url that this machine does not trust.
                       Only that certificate is accepted.
  --initiator-ignore <pattern>
                       Skip module or script URL substrings when labeling request initiators (comma-separated, repeatable).
  --capture-failed-bodies, --capture-body-url <glob|/regex/>
                       With --capture network: record redacted body previews of failed xhr/fetch/document
                       responses (including http_envelope=1 failures) and of matching URLs.
  --since <seq>, --url-contains <text>, --failed-only
                       browser-session network: records after a seq cursor, filtered, while the session is open.
  --cursor            Record a gliding pointer and click ripple; requires --capture video.
  --video-format      webm (default) or mp4 (requires ffmpeg with libx264; falls back to WebM).
  --video-size <WxH>  Recording frame size (default: viewport size; capped at 8,294,400 pixels).
                       The screencast is in CSS pixels; a larger size or higher DPR does not sharpen the video.
                       Session viewport sides must be 200–3840 px and device scale factor 1–3.
                       Use a pause step with durationMs (integer 0–10000) for a timed hold.
  --video-max-duration <dur>, --video-max-bytes <bytes>
                       Stop recording without closing the session (defaults: 5m, 50 MiB).
                       close returns video path, durationMs, width/height, markers, media_type,
                       size_bytes, sha256 and truncated, or a recording error.
  --lease-id <id>     Preview lease ID for preview-lease status/release.
  --lease-file <path> Preview lease metadata file for preview-lease status/release.
  --id <id>           Target id for target provision. Defaults to default.
  --kind <kind>       Target kind for target provision. Defaults to generic.
  --artifact-public-url-root <url>
                       Optional public artifact URL root for target provision.
  --artifact-path-prefix <path>
                       Optional safe relative artifact prefix for target provision.
  --trusted-origin <url>
                       Trusted browser-session origin for target provision. Repeatable.
  --mount <host:vfs>   Mount a host path into the runtime. Repeatable.
  --command <id>       Command/action id to execute.
  --arg <key=value>    Command argument. Repeatable.
  --wp <version>       WordPress version for Playground. Defaults to latest; accepts trunk, nightly, or numeric versions.
  --blueprint <json|file>
                        WordPress Playground blueprint JSON or path for boot or validate-blueprint.
  --snapshot <path>     Runtime snapshot JSON file for materialize-replay-package.
  --snapshot-ref <ref>  Optional external reference for the input snapshot source metadata.
  --artifacts <dir>    Artifact root directory.
  --preview-hold-seconds <n>
                       Keep the live Playground preview available after a successful run. Accepts seconds, minutes, or hours, e.g. 30s, 15m, or 2h; max 3600s unless WP_CODEBOX_PREVIEW_HOLD_MAX_SECONDS raises the cap.
  --preview-lease     Return after the preview is available while a detached child keeps the runtime alive until released or expired.
  --preview-port <n>   Start Playground on a fixed local port. Defaults to a random available port.
  --preview-bind <host>
                       Host/IP for the fixed-port WP Codebox preview proxy. Requires --preview-port.
                       Defaults to 127.0.0.1; use 0.0.0.0 only behind trusted network controls.
  --preview-public-url <url>
                         Public tunnel/proxy URL to report in preview artifacts and pass to Playground as site-url.
                         Upstream Playground remains loopback-bound; this only changes the WP Codebox proxy bind.
  --preview-lease-json <json>
                         wp-codebox/preview-lease/v1 envelope for public/local URL, expiry, alignment, and handoff metadata.
  --timeout <duration>  Maximum live recipe-run duration before emitting a structured timeout failure. Defaults to 25m.
  --policy <json|file> Runtime policy JSON or path to a JSON file. For recipe-run and recipe validate, this overrides the recipe-derived runtime policy and must include every command required by the recipe setup, probes, and workflow.
  --approve-external-service-writes
                       Explicitly approve short-lived managed writes to declared external-service boundaries when policy.approvals is on-write.
  --dry-run            Validate recipe-run and emit a resolved JSON plan without booting Playground or writing temp workspaces.
  --json               Emit machine-readable JSON.

Doctor and cleanup:
  doctor               Report binary/source fingerprint, stale processes, owned temp runtimes, and corrupt archives.
  cleanup              Remove only age-gated, inactive owned temp runtimes and safe corrupt runtime state.
  --fix                Allow mutating cleanup when command is doctor.
  --stale-after-seconds <n>
                       Age threshold for stale recipe-run processes and orphaned temp runtimes. Defaults to 3600.
  --archive-root <dir> Additional archive/cache root to scan for invalid .zip files. Repeatable.
  --run-registry <dir> Run registry checked for active preview leases and recent run heartbeats. Repeatable.
                       Defaults to ./artifacts/runs; additional defaults may be set with WP_CODEBOX_RUN_REGISTRY_ROOTS.

WordPress source:
  wordpress-source     Resolve --wp (exact version or latest; default latest) through the Playground
                       archive cache and print the host directory containing WordPress core source
                       (wp-includes/version.php). Extracted once per version to
                       <archive cache>/source/<version>/wordpress. --json prints one
                       wp-codebox/wordpress-source/v1 object; diagnostics go to stderr.

Workspace policy:
  --workspace-root <dir>
                       Workspace root to inspect. Defaults to the current directory.
  --writable-root <path>
                       Relative path that may be changed. Repeatable.
  --hidden-path <path> Relative path that must not be changed or exposed. Repeatable.
  --git                Use git status metadata, including ignored and unmerged entries.

Discovery:
  commands             Print supported runtime and recipe command metadata.
  runtime descriptor   Print public runtime readiness, capabilities, ability names, and contract manifest.
  schema recipe        Print the wp-codebox/workspace-recipe/v1 JSON Schema.

Version:
  version | --version | -v
                       Print the wp-codebox CLI version (read from the CLI package.json) and exit.

Recipe commands:
${recipeCommandIds.map((id) => `  ${id}`).join("\n")}

Example:
  wp-codebox run --mount ./examples/simple-plugin:/wordpress/wp-content/plugins/simple-plugin --command wordpress.run-php --arg code-file=./examples/simple-plugin/probe.php --artifacts ./artifacts --json`)
}
