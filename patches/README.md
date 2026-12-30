# Temporary Playground Overlay

`@wp-playground+cli+3.1.46.patch` makes blueprint worker threads rethrow fatal
`WebAssembly.RuntimeError` rejections originating from `php.wasm` after logging
them. Detection uses the error name because PHP-WASM errors may cross JavaScript
realm boundaries where `instanceof` is false. Other unhandled rejections retain
the released CLI's log-only behavior.
Without this narrow terminalization, a poisoned PHP-WASM worker remains alive
and leaves the parent request pending until the recipe timeout. Remove the patch
after the Playground CLI ships the same worker terminalization behavior.

The same patch also applies post-install mounts to sandboxed CLI subprocesses.
Spawned workers boot a request handler but do not install WordPress themselves,
so without this change they miss the plugin and Composer mounts used by the
parent. The patch also gives each child its own connection to the parent's
file-lock manager. This lets an isolated WordPress bootstrap open the shared
SQLite database without timing out on file-lock requests. Remove these changes
when upstream handles both mounts and file-lock forwarding for child workers.

The same patch threads the opt-in `wpCodeboxHostProcess` runCLI option through
`bootRequestHandler` in the ESM worker threads (`worker-thread-v1.js` and
`worker-thread-v2.js`). When the option is set (`runtime.hostProcess: "shell"`),
the worker imports Codebox's `host-process-spawn-handler.js` by URL. It then
installs a host `/bin/sh -c` spawn handler that wraps the sandboxed one. Without
the option the released sandboxed spawn handler is installed unchanged. Remove
this when Playground lets callers supply a spawn handler factory to CLI workers.

The follow-up `@wp-playground+cli+3.1.46+001+live-directory-mounts.patch`
exposes `mountHostDirectory` on the ESM CLI server to install a new NODEFS mount
on each request worker, not just one member of the pool. Workers retain it in
their post-install mount list for future PHP instances and subprocesses. Keeping
it separate lets the build apply it to dependency caches with the first patch
already installed. Remove it when the CLI exposes a live mount API with the
same coverage.

The manual `build-php-wasm-mysqli-poll-overlay.yml` workflow carries the C-level
`select()` wrapper and Asyncify imports from WordPress Playground PR
[#4170](https://github.com/WordPress/wordpress-playground/pull/4170). It
checksum-verifies the immutable patch and Playground revision
`581c7c172428159eb4e6c5309054a568cd39a97a`, rebuilds the PHP 8.3.32 Node
package, and verifies `mysqli_poll()` against MariaDB before uploading the
package and provenance. Remove the patch, vendored package, and workflow after
a published Playground package contains the same fix.

`runtime-overlays/php-wasm-node-8-4` carries the published `@php-wasm/node-8-4`
3.1.53 JSPI/Asyncify artifacts (Playground revision
`8cd60ace8c3d32c8cb2b569b7471fdd98f88013e`), which include the external-extension
ABI exports from WordPress Playground PR
[#4108](https://github.com/WordPress/wordpress-playground/pull/4108). The overlay
package version stays at 3.1.46 so `@php-wasm/node` 3.1.46 dedupes onto it. Remove
the overlay after the Playground driver and PHP 8.3 overlay move together onto a
release that contains both #4108 and #4170.

`@wp-playground+blueprints+3.1.46.patch` changes the wp-cli.phar source that
Playground injects whenever a blueprint uses `extraLibraries: ["wp-cli"]`, a
`wp-cli` step, or `enableMultisite`. Upstream hardcodes
`https://playground.wordpress.net/wp-cli.phar` (still true in 3.1.56); that
host returned 403 on 2026-09-28 and blocked every Extra Chill network deploy
(#2537). The patch makes two changes to both the CJS and ESM builds:

- The URL points at the official wp-cli build pinned by commit on
  raw.githubusercontent.com, which serves CORS headers. Browser Playground
  downloads the phar from there.
- When `globalThis[Symbol.for("wp-codebox.wp-cli-phar-loader")]` is set,
  resources with that URL are read from the loader instead of fetched. The Node
  runtime sets it before every boot, so Playground's single-attempt download can
  no longer fail a boot (#2710).

The loader is `packages/runtime-playground/src/wp-cli-phar-source.ts`. It reads
the copy bundled at `packages/runtime-playground/wp-cli/wp-cli.phar`, checks its
sha256, and makes no network request. If that copy is missing or corrupt, it
warns and downloads the pinned URL, with the same retries as recipe zip sources
and the same sha256 check. Setting `WP_CODEBOX_WP_CLI_PHAR_URL` skips the bundled
copy and downloads that URL on each boot that needs WP-CLI, with retries but
without a sha256 check, because the override may be a different build.

To bump wp-cli:

1. Pick a commit of `wp-cli/builds` whose `phar/wp-cli.phar` is the wanted
   release. Download it over `packages/runtime-playground/wp-cli/wp-cli.phar` and
   compare it with the `phar/wp-cli.phar.sha512` file of the same commit.
2. Update `version`, `commit`, and `sha256` in `WP_CLI_PHAR` in
   `wp-cli-phar-source.ts`.
3. Replace the commit in both URLs in the patch. Browsers cannot read the
   TypeScript pin, so the URL is repeated there.
4. Run `npm ci` and `npx tsx tests/wp-cli-phar-source.test.ts`, which fails if the
   phar, the pin, and the patch disagree.

Remove the patch once Playground lets callers supply the wp-cli resource.
