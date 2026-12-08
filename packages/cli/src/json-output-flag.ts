// Dependency-free so the CLI entrypoint and router can detect `--json` without
// loading output.ts (which pulls in runtime-core and the runtime backends).
export function wantsJsonOutput(args: readonly string[]): boolean {
  return args.includes("--json") || args.includes("--format=json") || args.some((arg, index) => arg === "--format" && args[index + 1] === "json")
}
