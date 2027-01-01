import { runCliEntrypoint } from "./cli-main.js"
import { runCli } from "./cli-entry.js"

/**
 * Entry point of the `wp-codebox-browser-session` release package: `browser-session` on existing sites, and `version`.
 * The package leaves out WordPress Playground, so everything that starts a WordPress of its own is refused here.
 */
runCliEntrypoint(process.argv.slice(2), async (args) => {
  if (args[0] !== "browser-session" && args[0] !== "version") {
    throw new Error("This package runs only `browser-session` and `version`. Install the full WP Codebox CLI for other commands.")
  }
  if (args.includes("--playground")) {
    throw new Error("This package has no WordPress Playground. Pass --site-url <url>, or install the full WP Codebox CLI for --playground.")
  }
  return runCli(args)
})
