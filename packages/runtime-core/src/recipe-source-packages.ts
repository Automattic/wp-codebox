import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import { safeArtifactRelativePath } from "./artifact-paths.js"
import { pathIsWithinRoot } from "./file-tree-policy.js"
import type { ManagedHostCommandConfig } from "./managed-host-command.js"
import { prepareLocalSourceStageSync, preparedSourcePath, preparedSourceRoot } from "./prepared-source-staging.js"
import { SANDBOX_WORKSPACE_ROOT } from "./runtime-action-adapter.js"
import type { WorkspaceRecipe, WorkspaceRecipeDeclaredArtifact, WorkspaceRecipeSourcePackage, WorkspaceRecipeStagedFile } from "./runtime-contracts.js"

export interface SourcePackageBlocker {
  code: string
  path: string
  message: string
}

export interface CompiledSourcePackage {
  name: string
  stagedFile: WorkspaceRecipeStagedFile
  artifact?: WorkspaceRecipeDeclaredArtifact
}

export interface RecipeTemplateInput {
  recipe?: Partial<WorkspaceRecipe>
  sourcePackages?: WorkspaceRecipeSourcePackage[]
}

export interface PreparedRecipeSourcePackageOptions {
  source: string
  slug: string
  artifactsRoot: string
  originalSource?: string
  sourceRoot?: string
  sourceSubpath?: string
  packageRootName?: string
  composerInstallArgs?: string[]
}

export interface CompiledRecipeTemplate {
  recipe: WorkspaceRecipe
  sourcePackages: CompiledSourcePackage[]
  blockers: SourcePackageBlocker[]
}

export function compileRecipeTemplate(input: RecipeTemplateInput): CompiledRecipeTemplate {
  const base = input.recipe ?? {}
  const sourcePackages = input.sourcePackages ?? base.inputs?.sourcePackages ?? []
  const blockers = sourcePackages.flatMap((sourcePackage, index) => validateSourcePackage(sourcePackage, `$.sourcePackages[${index}]`))
  const compiled = blockers.length > 0 ? [] : sourcePackages.map((sourcePackage) => compileSourcePackage(sourcePackage))
  const existingInputs = base.inputs ?? {}
  const existingArtifacts = base.artifacts ?? {}
  const recipe: WorkspaceRecipe = {
    schema: "wp-codebox/workspace-recipe/v1",
    ...base,
    inputs: {
      ...existingInputs,
      sourcePackages: sourcePackages.length > 0 ? sourcePackages : existingInputs.sourcePackages,
    },
    workflow: base.workflow && Array.isArray(base.workflow.steps) ? base.workflow : { steps: [{ command: "inspect-mounted-inputs" }] },
    artifacts: {
      ...existingArtifacts,
      paths: [...(existingArtifacts.paths ?? []), ...compiled.flatMap((entry) => entry.artifact ? [entry.artifact] : [])],
    },
  }

  return { recipe, sourcePackages: compiled, blockers }
}

export function compileSourcePackage(sourcePackage: WorkspaceRecipeSourcePackage): CompiledSourcePackage {
  const name = normalizeSourcePackageName(sourcePackage.name)
  const target = normalizeWorkspaceRelativeTarget(sourcePackage.target)
  const stagedFile: WorkspaceRecipeStagedFile = { source: sourcePackage.source, target }
  const artifact = sourcePackageArtifact(sourcePackage, name, target)
  return { name, stagedFile, ...(artifact ? { artifact } : {}) }
}

export function validateSourcePackage(sourcePackage: WorkspaceRecipeSourcePackage, path = "$"): SourcePackageBlocker[] {
  const blockers: SourcePackageBlocker[] = []
  try {
    normalizeSourcePackageName(sourcePackage.name)
  } catch (error) {
    blockers.push({ code: "invalid-source-package-name", path: `${path}.name`, message: errorMessage(error) })
  }
  try {
    normalizeWorkspaceRelativeTarget(sourcePackage.target)
  } catch (error) {
    blockers.push({ code: "invalid-source-package-target", path: `${path}.target`, message: errorMessage(error) })
  }
  for (const [index, pattern] of [...(sourcePackage.allow ?? []), ...(sourcePackage.deny ?? [])].entries()) {
    try {
      normalizeSourcePackagePattern(pattern)
    } catch (error) {
      blockers.push({ code: "invalid-source-package-filter", path: `${path}.filters[${index}]`, message: errorMessage(error) })
    }
  }
  return blockers
}

export function normalizeSourcePackageName(name: string): string {
  if (typeof name !== "string") {
    throw new Error("Source package names must be strings")
  }
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(name)) {
    throw new Error(`Source package names must be stable identifiers: ${name}`)
  }
  return name
}

export function normalizeWorkspaceRelativeTarget(target: string): string {
  const normalized = normalizeReviewerSafePath(target)
  if (normalized === SANDBOX_WORKSPACE_ROOT.slice(1) || normalized.startsWith(`${SANDBOX_WORKSPACE_ROOT.slice(1)}/`)) {
    return `/${normalized}`
  }
  return `${SANDBOX_WORKSPACE_ROOT}/${normalized}`
}

export function normalizeReviewerSafePath(path: string): string {
  if (typeof path !== "string") {
    throw new Error("Path must be a string")
  }
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\/+/, "")
  if (!normalized || /^[A-Za-z]:($|\/)/.test(normalized)) {
    throw new Error("Path must be relative and reviewer-safe")
  }
  const segments = normalized.split("/").filter(Boolean)
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error("Path must not contain current-directory or parent-directory segments")
  }
  return segments.join("/")
}

export function normalizeSourcePackagePattern(pattern: string): string {
  const normalized = normalizeReviewerSafePath(pattern.replace(/\*+$/g, ""))
  return pattern.endsWith("*") ? `${normalized}*` : normalized
}

export function sourcePackagePathAllowed(relativePath: string, allow: string[] = [], deny: string[] = []): boolean {
  const safePath = normalizeReviewerSafePath(relativePath)
  const denied = deny.some((pattern) => sourcePackagePatternMatches(safePath, pattern))
  if (denied) {
    return false
  }
  return allow.length === 0 || allow.some((pattern) => sourcePackagePatternMatches(safePath, pattern) || sourcePackagePatternDescendsFrom(safePath, pattern))
}

function sourcePackagePatternMatches(relativePath: string, pattern: string): boolean {
  const normalized = normalizeSourcePackagePattern(pattern)
  if (normalized.endsWith("*")) {
    return relativePath.startsWith(normalized.slice(0, -1))
  }
  return relativePath === normalized || relativePath.startsWith(`${normalized}/`)
}

function sourcePackagePatternDescendsFrom(relativePath: string, pattern: string): boolean {
  const normalized = normalizeSourcePackagePattern(pattern).replace(/\*$/, "")
  return normalized.startsWith(`${relativePath}/`)
}

function sourcePackageArtifact(sourcePackage: WorkspaceRecipeSourcePackage, name: string, target: string): WorkspaceRecipeDeclaredArtifact | undefined {
  if (!sourcePackage.artifact) {
    return undefined
  }
  const artifact = typeof sourcePackage.artifact === "object" ? sourcePackage.artifact : {}
  return {
    name: artifact.name ?? `source-package-${name}`,
    path: artifact.path ?? `${target.replace(/\/+$/, "")}/.wp-codebox-source-package.json`,
    required: artifact.required ?? false,
    parseJson: true,
    metadata: { kind: "source-package-provenance", sourcePackage: name },
  }
}

export function assertPathInside(root: string, path: string): void {
  const relativePath = relative(resolve(root), resolve(path))
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error(`Path must stay inside source package root: ${path}`)
  }
}

export function sourcePackageArtifactPath(path: string): string {
  return safeArtifactRelativePath(path)
}

export function prepareRecipeSourcePackageSync(options: PreparedRecipeSourcePackageOptions): string {
  return prepareRecipePluginSourceSync(options).source
}

export function prepareRecipePluginSourceSync(options: PreparedRecipeSourcePackageOptions): { source: string; sourceRoot?: string } {
  const packageRootName = options.packageRootName ?? "prepared-source-packages"
  const source = options.source
  const declaredRoot = options.sourceRoot
  const originalSource = declaredRoot ?? (options.originalSource || source)
  const sourceSubpath = options.sourceSubpath ? normalizeReviewerSafePath(options.sourceSubpath) : inferredSourceSubpath(source, originalSource)
  const prepared = (source: string, root: string) => {
    if (declaredRoot === undefined) return { source }
    const sourceRoot = realpathSync(root)
    const resolvedSource = realpathSync(source)
    if (!pathIsWithinRoot(resolvedSource, sourceRoot)) {
      throw new Error("Plugin sourceRoot must contain the mount source after resolving symlinks.")
    }
    return { source: resolvedSource, sourceRoot }
  }
  if (!source) return { source }

  if (declaredRoot !== undefined) {
    prepared(localSourcePath(source), localSourcePath(declaredRoot))
  }
  if (!options.artifactsRoot) {
    return prepared(prepareRecipeSourcePackageWithoutArtifacts(source, originalSource, options.slug, sourceSubpath), localSourcePath(originalSource))
  }

  const preparedRoot = preparedSourceRoot(options.artifactsRoot, packageRootName)
  const preparedSource = preparedSourcePath(options.artifactsRoot, packageRootName, options.slug)
  const localOriginal = localSourcePath(originalSource)
  if (pathExists(localOriginal)) {
    const copySource = declaredRoot === undefined ? localOriginal : realpathSync(localOriginal)
    const originalPlugin = prepared(join(copySource, sourceSubpath), copySource)
    const originalPluginSource = originalPlugin.source
    const preparedPluginSource = join(preparedSource, declaredRoot === undefined ? sourceSubpath : relative(copySource, originalPluginSource))
    if (resolve(copySource) !== resolve(preparedSource)) {
      prepareLocalSourceStageSync({
        source: copySource,
        sourceRef: originalSource,
        targetRoot: preparedRoot,
        targetName: options.slug,
        cleanupRoot: false,
        verbatimSymlinks: declaredRoot !== undefined,
      })
    } else {
      mkdirSync(preparedSource, { recursive: true })
    }
    const result = prepared(preparedPluginSource, preparedSource)
    if (pathExists(join(originalPluginSource, "vendor", "autoload.php"))) {
      preserveExistingComposerVendor(originalPluginSource, preparedPluginSource, declaredRoot !== undefined)
      bridgePackageAutoloaderToComposerAutoload(preparedPluginSource)
      return result
    }
    if (!pathExists(join(preparedPluginSource, "composer.json"))) {
      preserveExistingComposerVendor(originalPluginSource, preparedPluginSource, declaredRoot !== undefined)
      return result
    }
    const installedSource = installComposerDependenciesForSourcePackageSync(preparedPluginSource, options.slug, preparedRoot, options.composerInstallArgs)
    bridgePackageAutoloaderToComposerAutoload(installedSource)
    return prepared(installedSource, preparedSource)
  }

  return { source: prepareRecipeSourcePackageWithoutArtifacts(source, source, options.slug, "") }
}

function preserveExistingComposerVendor(originalPluginSource: string, preparedPluginSource: string, verbatimSymlinks: boolean): void {
  const originalVendor = join(originalPluginSource, "vendor")
  const preparedVendor = join(preparedPluginSource, "vendor")
  if (!pathExists(originalVendor)) return
  rmSync(preparedVendor, { recursive: true, force: true })
  mkdirSync(preparedPluginSource, { recursive: true })
  cpSync(originalVendor, preparedVendor, { recursive: true, verbatimSymlinks })
}

export function bridgePackageAutoloaderToComposerAutoload(pluginSource: string): void {
  const packageAutoloader = join(pluginSource, "vendor", "autoload_packages.php")
  const composerAutoloader = join(pluginSource, "vendor", "autoload.php")
  if (!pathExists(packageAutoloader) || !pathExists(composerAutoloader)) return

  const bridge = "require_once __DIR__ . '/autoload.php';"
  const contents = readFileSync(packageAutoloader, "utf8")
  const initCall = "Autoloader::init();"
  let bridged = contents.includes(bridge) ? contents : contents.includes(initCall) ? contents.replace(initCall, `${bridge}\n${initCall}`) : `${contents.trimEnd()}\n${bridge}\n`
  const classmapLoader = composerInstalledPackageClassmapLoader(pluginSource)
  if (classmapLoader && !bridged.includes("$wp_codebox_composer_package_classmap")) {
    bridged = `${bridged.trimEnd()}\n${classmapLoader}`
  }
  if (bridged !== contents) {
    writeFileSync(packageAutoloader, bridged)
  }
}

interface ComposerInstalledPackage {
  name: string
  "install-path"?: string
  autoload?: { classmap?: string | string[] }
}

function composerInstalledPackageClassmapLoader(pluginSource: string): string {
  const installedPath = join(pluginSource, "vendor", "composer", "installed.json")
  if (!pathExists(installedPath)) return ""
  const installed = JSON.parse(readFileSync(installedPath, "utf8")) as unknown
  const classmapPaths = composerInstalledPackages(installed).flatMap((pkg) => composerInstalledPackageClassmapPaths(pkg))
  if (classmapPaths.length === 0 || !pathIsFile(join(pluginSource, "vendor", "composer", "autoload_classmap.php"))) return ""
  return `
$wp_codebox_composer_package_classmap = __DIR__ . '/composer/autoload_classmap.php';
if (is_file($wp_codebox_composer_package_classmap)) {
    spl_autoload_register(static function (string $class) use ($wp_codebox_composer_package_classmap): void {
        static $classmap = null;
        if (null === $classmap) {
            $loaded_classmap = require $wp_codebox_composer_package_classmap;
            $classmap = is_array($loaded_classmap) ? $loaded_classmap : array();
        }
        if (!is_array($classmap) || !isset($classmap[$class]) || !is_file($classmap[$class])) {
            return;
        }
        require_once $classmap[$class];
    }, true, true);
}
`
}

function pathIsFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function composerInstalledPackages(installed: unknown): ComposerInstalledPackage[] {
  if (Array.isArray(installed)) return installed.filter(isComposerInstalledPackage)
  if (installed && typeof installed === "object" && Array.isArray((installed as { packages?: unknown }).packages)) {
    return (installed as { packages: unknown[] }).packages.filter(isComposerInstalledPackage)
  }
  return []
}

function isComposerInstalledPackage(value: unknown): value is ComposerInstalledPackage {
  return Boolean(value) && typeof value === "object" && typeof (value as { name?: unknown }).name === "string"
}

function composerInstalledPackageClassmapPaths(pkg: ComposerInstalledPackage): string[] {
  if (typeof pkg["install-path"] !== "string") return []
  const classmap = pkg.autoload?.classmap
  const entries = Array.isArray(classmap) ? classmap : typeof classmap === "string" ? [classmap] : []
  return entries
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && !isAbsolute(entry) && !entry.includes(".."))
    .map((entry) => `${pkg["install-path"]!.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")}/${entry.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")}`)
}

export function composerManagedHostEnv(): Record<string, string> {
  const home = process.env.HOME || homedir()
  return {
    ...(home ? { HOME: home } : {}),
    // Let Composer resolve its HOME/XDG defaults unless the host overrides them.
    ...Object.fromEntries(
      ["COMPOSER_HOME", "COMPOSER_CACHE_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]
        .flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]!]]),
    ),
    COMPOSER_MIRROR_PATH_REPOS: "1",
  }
}

/**
 * Default arguments for hydrating a source package's Composer dependencies.
 *
 * Hydration exists to produce an autoloader and vendor tree. It must not run
 * package-supplied code, and it must not depend on ambient host state:
 *
 * - `--no-scripts` keeps package scripts from executing.
 * - `--no-plugins` keeps Composer plugins from executing. Plugins are a
 *   strictly more powerful hook than scripts, so allowing them would leave the
 *   larger hole open. It also decouples hydration from the host's
 *   `allow-plugins` policy: `composer/installers` is required by nearly every
 *   `"type": "wordpress-plugin"` package, and without this flag Composer aborts
 *   with `PluginManager` errors unless the host has pre-authorized it. Its only
 *   job — relocating packages inside a real WordPress tree — is irrelevant
 *   here, because callers mount the package at its sandbox path explicitly.
 */
export const COMPOSER_SOURCE_PACKAGE_INSTALL_ARGS: readonly string[] = [
  "install",
  "--no-dev",
  "--prefer-dist",
  "--no-interaction",
  "--no-progress",
  "--no-scripts",
  "--no-plugins",
]

const DEFAULT_COMPOSER_TIMEOUT_MS = 10 * 60_000

function composerTimeoutMs(): number {
  const value = process.env.WP_CODEBOX_COMPOSER_TIMEOUT_MS ?? ""
  const timeoutMs = /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_COMPOSER_TIMEOUT_MS
}

export function composerManagedHostCommandConfig(options: {
  cwd: string
  allowedCwdRoots: string[]
  args?: string[]
  label: string
  timeoutMs?: number
  maxOutputBytes?: number
}): ManagedHostCommandConfig {
  return {
    command: "composer",
    args: options.args ?? [...COMPOSER_SOURCE_PACKAGE_INSTALL_ARGS],
    cwd: options.cwd,
    env: composerManagedHostEnv(),
    allowedCwdRoots: options.allowedCwdRoots,
    inheritedEnv: ["HOME", "COMPOSER_HOME", "COMPOSER_CACHE_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"],
    timeoutMs: options.timeoutMs ?? composerTimeoutMs(),
    maxOutputBytes: options.maxOutputBytes ?? 1024 * 1024 * 10,
    label: options.label,
  }
}

function prepareRecipeSourcePackageWithoutArtifacts(source: string, originalSource: string, slug: string, sourceSubpath: string): string {
  const localSource = localSourcePath(originalSource)
  const pluginSource = sourceSubpath ? join(localSource, sourceSubpath) : localSource
  if (!pathExists(join(pluginSource, "composer.json"))) {
    return pathExists(pluginSource) ? pluginSource : source
  }
  if (pathExists(join(pluginSource, "vendor", "autoload.php"))) {
    return pluginSource
  }
  throw new Error(`Plugin ${slug} requires Composer dependencies but no artifacts directory is available for staging.`)
}

function inferredSourceSubpath(source: string, originalSource: string): string {
  const localSource = localSourcePath(source)
  const localOriginalSource = localSourcePath(originalSource)
  const relativePath = relative(resolve(localOriginalSource), resolve(localSource))
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return ""
  }
  return normalizeReviewerSafePath(relativePath)
}

function installComposerDependenciesForSourcePackageSync(source: string, slug: string, allowedRoot: string, composerInstallArgs?: string[]): string {
  if (!pathExists(join(source, "composer.json"))) {
    return source
  }

  const config = composerManagedHostCommandConfig({
    cwd: source,
    allowedCwdRoots: [allowedRoot],
    args: composerInstallArgs ?? [...COMPOSER_SOURCE_PACKAGE_INSTALL_ARGS],
    label: `hydrate Composer source package ${slug}`,
  })
  const result = spawnSync(config.command, config.args, {
    cwd: source,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...config.env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (result.status !== 0) {
    throw new Error(`Composer install failed for plugin ${slug}: ${result.stderr || result.stdout || `exit ${result.status}`}`)
  }
  if (!pathExists(join(source, "vendor", "autoload.php"))) {
    throw new Error(`Composer install for plugin ${slug} did not create vendor/autoload.php.`)
  }
  return source
}

function localSourcePath(source: string): string {
  return pathExists(source) ? resolve(source) : source
}

function pathExists(filePath: string): boolean {
  return existsSync(filePath)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
