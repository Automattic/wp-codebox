import { resolveRuntimeSecretEnvTargets, type RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import { existsSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { HostProcessPathMapping, HostProcessWorkerOptions } from "./host-process-spawn-handler.js"

export const HOST_PROCESS_EXECUTION_SCHEMA = "wp-codebox/host-process-execution/v1" as const
export const HOST_PROCESS_EXECUTION_EVENT = "runtime.host-process-execution" as const

/** Host environment names forwarded to host commands so tools resolve as they do natively. */
const HOST_BASE_ENV_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const

export interface HostProcessExecutionEvidence {
  schema: typeof HOST_PROCESS_EXECUTION_SCHEMA
  enabled: true
  mode: "shell"
  shell: "/bin/sh -c"
  trust: "host-process-execution-enabled"
  sharedPaths: {
    /** Per-run host temp directory, mounted at the same path inside PHP and used as sys_temp_dir and TMPDIR. */
    tempDirectory: string
    /** VFS paths whose host directories back the host command working directory. */
    workingDirectoryMappings: HostProcessPathMapping[]
  }
  /** Names only: values may include run secrets. */
  environmentNames: string[]
}

export interface HostProcessExecution {
  workerOptions: HostProcessWorkerOptions
  evidence: HostProcessExecutionEvidence
  /** Identity mount for the per-run temp directory. */
  tempMount: { hostPath: string; vfsPath: string }
  /** PHP ini entries that point PHP's temp dir at the shared directory. */
  iniEntries: Record<string, string>
  /** Environment exposed to PHP so getenv() and proc_open($env) agree with host commands. */
  phpEnv: Record<string, string>
  dispose(): Promise<void>
}

export function hostProcessExecutionEnabled(spec: RuntimeCreateSpec): boolean {
  return spec.environment.hostProcess === "shell"
}

/**
 * Prepares opt-in host process execution for one runtime. Returns undefined
 * when the capability is off, which keeps Playground's sandboxed spawn handler.
 */
export async function prepareHostProcessExecution(
  spec: RuntimeCreateSpec,
  mounts: Array<{ source: string; target: string }>,
  options: { wordpressDirectory?: string; distributionEnv?: Record<string, unknown> } = {},
): Promise<HostProcessExecution | undefined> {
  if (!hostProcessExecutionEnabled(spec)) return undefined

  // Identity mounts need the canonical host path (for example /private/var on macOS).
  const tempDirectory = await realpath(await mkdtemp(join(tmpdir(), "wp-codebox-host-process-")))
  const pathMappings: HostProcessPathMapping[] = [
    { vfsPath: tempDirectory, hostPath: tempDirectory },
    ...(options.wordpressDirectory ? [{ vfsPath: "/wordpress", hostPath: options.wordpressDirectory }] : []),
    ...mounts.map((mount) => ({ vfsPath: mount.target, hostPath: mount.source })),
  ]
  const hostBase: Record<string, string> = {}
  for (const name of HOST_BASE_ENV_NAMES) {
    const value = process.env[name]
    if (typeof value === "string") hostBase[name] = value
  }
  const runEnv: Record<string, string> = {
    ...stringEnv(options.distributionEnv),
    ...(spec.runtimeEnv ?? {}),
    ...resolveRuntimeSecretEnvTargets(spec.secretEnv ?? {}, spec.secretEnvTargets),
  }
  const env = { ...hostBase, ...runEnv, TMPDIR: tempDirectory }

  return {
    workerOptions: {
      mode: "shell",
      module: hostProcessSpawnHandlerModuleUrl(),
      env,
      tempDirectory,
      pathMappings,
    },
    evidence: {
      schema: HOST_PROCESS_EXECUTION_SCHEMA,
      enabled: true,
      mode: "shell",
      shell: "/bin/sh -c",
      trust: "host-process-execution-enabled",
      sharedPaths: { tempDirectory, workingDirectoryMappings: pathMappings },
      environmentNames: Object.keys(env).sort(),
    },
    tempMount: { hostPath: tempDirectory, vfsPath: tempDirectory },
    iniEntries: { sys_temp_dir: tempDirectory },
    phpEnv: {
      ...(hostBase.PATH ? { PATH: hostBase.PATH } : {}),
      TMPDIR: tempDirectory,
    },
    async dispose() {
      await rm(tempDirectory, { recursive: true, force: true })
    },
  }
}

/** Playground workers import the handler by URL; source checkouts run the `.ts` module. */
function hostProcessSpawnHandlerModuleUrl(): string {
  const compiled = new URL("./host-process-spawn-handler.js", import.meta.url)
  return existsSync(fileURLToPath(compiled)) ? compiled.href : new URL("./host-process-spawn-handler.ts", import.meta.url).href
}

function stringEnv(values: Record<string, unknown> | undefined): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(values ?? {})) {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) env[name] = value === null ? "" : String(value)
  }
  return env
}
