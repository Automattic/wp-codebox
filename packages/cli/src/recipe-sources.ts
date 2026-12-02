import { createHash } from "node:crypto"
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compileSourcePackage, composerManagedHostCommandConfig, composerManagedHostEnv, normalizeReviewerSafePath, pathIsWithinRoot, sourcePackagePathAllowed, type WorkspaceRecipeSourcePackage } from "@automattic/wp-codebox-core"
import type { MountSpec, WorkspaceRecipe, WorkspaceRecipeDependencyOverlay, WorkspaceRecipeExtraPlugin, WorkspaceRecipeExtraTheme, WorkspaceRecipeRuntimeOverlay, WorkspaceRecipeStagedFile, WorkspaceRecipeWorkspace, WorkspaceRecipeWorkspacePreload, WorkspaceRecipeWorkspacePreloadRepository } from "@automattic/wp-codebox-core"
import { executeManagedHostCommand, resolvePluginEntrypointContract, resolveThemeEntrypointContract } from "@automattic/wp-codebox-core"
import { collectPreparedSourceCleanupPaths, DEFAULT_PREPARED_SOURCE_EXCLUDE_NAMES, localPreparedSourceProvenance, prepareLocalSourceStageSync, SANDBOX_WORKSPACE_ROOT, type PreparedSourceProvenance } from "@automattic/wp-codebox-core/internals"
import { registerRuntimeOverlayDescriptor, runtimeOverlayDescriptor } from "./runtime-overlay-registry.js"
import { evaluateSourcePolicy, evaluateZipSourcePolicy, sourcePolicySnapshot, type SourcePolicyIssue } from "./source-policy.js"
import { prepareLocalZipSource, prepareZipSource } from "./zip-source.js"

export { ALLOW_NETWORK_DOWNLOADS_ENV, ALLOWED_DOWNLOAD_HOSTS_ENV, allowedDownloadHosts, isSha256, maxDownloadBytes, maxExtractedBytes, maxExtractedFiles, MAX_DOWNLOAD_BYTES_ENV, MAX_EXTRACTED_BYTES_ENV, MAX_EXTRACTED_FILES_ENV, REQUIRE_SOURCE_SHA256_ENV, sourceSha256Required } from "./source-policy.js"

const PHP_AI_CLIENT_RUNTIME_OVERLAY_TARGET = "/wordpress/wp-includes/php-ai-client"
const PHP_SCOPER_DOWNLOAD_ATTEMPTS = 3
const PHP_SCOPER_DOWNLOAD_TIMEOUT_MS = 120_000
const MAX_COMPOSER_INSTALLER_PATHS = 64
const MAX_COMPOSER_INSTALLER_PACKAGES = 256
const MAX_COMPOSER_PACKAGE_TREE_ENTRIES = 100_000
const BUNDLED_MDI_NATIVE_SOURCE = "wp-codebox:mdi-native"
const BUNDLED_MDI_NATIVE_ARCHIVE = fileURLToPath(new URL("../../../runtime-overlays/mdi-native/markdown-database-integration-4cf0a57.zip", import.meta.url))

export interface PreparedWorkspaceMount {
  source: string
  target: string
  mode: "readonly" | "readwrite"
  cleanupPaths: string[]
  metadata: Record<string, unknown>
}

interface PreparedWorkspaceSource {
  source: string
  baselineSource: string
  cleanupPaths: string[]
}

export type RecipeSourceType = "local" | "https_zip" | "wporg_plugin_zip"

export interface RecipeSourceProvenance {
  kind: RecipeSourceType
  original: string
  resolvedUrl?: string
  digest?: {
    sha256: string
    expected?: string
    verified?: boolean
  }
  policy?: {
    host: string
    maxDownloadBytes: number
    maxExtractedBytes: number
    maxExtractedFiles: number
    sha256Required: boolean
  }
  localPathCategory?: "recipe-relative" | "temporary-download" | "temporary-composer-autoload"
}

interface PreparedExternalSource {
  source: string
  sourceRoot?: string
  cleanupPaths: string[]
  provenance: RecipeSourceProvenance
}

export interface PreparedExtraPlugin {
  source: string
  sourceRoot?: string
  slug: string
  target: string
  pluginFile: string
  activate: boolean
  loadAs: "plugin" | "mu-plugin"
  cleanupPaths: string[]
  provenance: RecipeSourceProvenance
  metadata?: Record<string, unknown>
}

type BootActivePluginCandidate = Pick<PreparedExtraPlugin, "pluginFile" | "activate" | "loadAs">

export interface PreparedExtraTheme {
  source: string
  slug: string
  target: string
  activate: boolean
  themeName: string
  template?: string
  cleanupPaths: string[]
  provenance: RecipeSourceProvenance
  metadata?: Record<string, unknown>
}

export type RecipeStagedFileProvenance = PreparedSourceProvenance

export interface PreparedStagedFile {
  source: string
  originalSource: string
  sourceRef: string
  target: string
  type: MountSpec["type"]
  mode: MountSpec["mode"]
  cleanupPaths: string[]
  provenance: RecipeStagedFileProvenance
  metadata: Record<string, unknown>
}

export interface SourcePackageProvenance {
  schema: "wp-codebox/source-package-provenance/v1"
  name: string
  source: RecipeStagedFileProvenance
  target: string
  allow: string[]
  deny: string[]
  digest: { sha256: string }
  materializedAt: string
}

export interface PreparedRuntimeOverlay {
  source: string
  target: string
  type: "directory"
  mode: "readonly"
  cleanupPaths: string[]
  metadata: Record<string, unknown>
}

export interface PreparedDependencyOverlay {
  source: string
  sourceRef: string
  reference?: string
  target: string
  package: string
  consumer: string
  type: "directory"
  mode: "readonly"
  cleanupPaths: string[]
  metadata: Record<string, unknown>
}

export interface ParsedRecipeSource {
  type: RecipeSourceType
  resolvedUrl: string
  host: string
  expectedSha256?: string
  wporgSlug?: string
}

const PHP_SCOPER_VERSION = "0.18.17"
const PHP_SCOPER_URL = `https://github.com/humbug/php-scoper/releases/download/${PHP_SCOPER_VERSION}/php-scoper.phar`

export type RecipeSourcePolicyIssue = SourcePolicyIssue
export const evaluateRecipeSourcePolicy = evaluateSourcePolicy

function normalizedWorkspaceSeedExcludePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")
}

function workspaceSeedExcludeMatches(relativePath: string, excludePath: string): boolean {
  const normalizedRelativePath = normalizedWorkspaceSeedExcludePath(relativePath)
  const normalizedExcludePath = normalizedWorkspaceSeedExcludePath(excludePath)
  if (!normalizedExcludePath) {
    return false
  }

  if (normalizedExcludePath.endsWith("*")) {
    return normalizedRelativePath.startsWith(normalizedExcludePath.slice(0, -1))
  }

  return normalizedRelativePath === normalizedExcludePath || normalizedRelativePath.startsWith(`${normalizedExcludePath}/`)
}

function shouldCopyWorkspaceSeedEntry(sourceRoot: string, entry: string, excludePaths: string[] = []): boolean {
  const relativePath = relative(sourceRoot, entry)
  if (!relativePath) {
    return true
  }

  return !excludePaths.some((excludePath) => workspaceSeedExcludeMatches(relativePath, excludePath))
}

async function copyWorkspaceSeedDirectory(source: string, target: string, excludePaths: string[] = []): Promise<void> {
  await cp(source, target, {
    recursive: true,
    filter: (entry) => shouldCopyWorkspaceSeedEntry(source, entry, excludePaths),
  })
}

export async function prepareRecipeWorkspaces(recipe: WorkspaceRecipe, recipeDirectory: string): Promise<PreparedWorkspaceMount[]> {
  const workspaces = recipe.inputs?.workspaces ?? []
  const mounts: PreparedWorkspaceMount[] = []
  try {
    for (const [index, workspace] of workspaces.entries()) {
      const slug = workspace.seed.slug ?? basename(resolve(recipeDirectory, workspace.seed.source ?? `workspace-${index}`))
      const prepared = await prepareRecipeWorkspace(workspace, recipeDirectory, slug)
      const target = workspace.target ?? defaultWorkspaceTarget(workspace, slug)
      mounts.push({
        source: prepared.source,
        target,
        mode: workspace.mode ?? "readwrite",
        cleanupPaths: prepared.cleanupPaths,
        metadata: {
          kind: "recipe-workspace",
          index,
          seed: workspace.seed,
          baselineSource: prepared.baselineSource,
          target,
          workspaceRoot: SANDBOX_WORKSPACE_ROOT,
          sourceMode: workspace.sourceMode ?? "repo-backed",
        },
      })
    }
    return mounts
  } catch (error) {
    await cleanupRecipeWorkspaces(mounts)
    throw error
  }
}

export async function prepareRecipeWorkspacePreloads(recipe: WorkspaceRecipe): Promise<PreparedWorkspaceMount[]> {
  const preloads = recipe.inputs?.workspace_preloads ?? []
  const mounts: PreparedWorkspaceMount[] = []
  for (const [preloadIndex, preload] of preloads.entries()) {
    for (const [repositoryIndex, repository] of preload.payload.repositories.entries()) {
      mounts.push(await prepareWorkspacePreloadRepository(preload, repository, preloadIndex, repositoryIndex))
    }
  }

  return mounts
}

async function prepareWorkspacePreloadRepository(preload: WorkspaceRecipeWorkspacePreload, repository: WorkspaceRecipeWorkspacePreloadRepository, preloadIndex: number, repositoryIndex: number): Promise<PreparedWorkspaceMount> {
  if (!/^[a-z0-9-]+$/.test(repository.name)) {
    throw new Error(`Workspace preload repository name must be a slug: ${repository.name}`)
  }
  if (!workspacePreloadRepositoryUrlAllowed(repository.url)) {
    throw new Error(`Workspace preload repository url must be an HTTPS or SSH Git URL: ${repository.url}`)
  }

  const root = await mkdtemp(join(tmpdir(), `wp-codebox-workspace-preload-${repository.name}-`))
  const source = join(root, repository.name)
  try {
    await executeManagedHostCommand({ command: "git", args: ["clone", "--quiet", repository.url, source], cwd: root, allowedCwdRoots: [root], label: "clone workspace preload repository" })
    if (repository.ref) {
      await executeManagedHostCommand({ command: "git", args: ["checkout", "--quiet", repository.ref], cwd: source, allowedCwdRoots: [root], label: "checkout workspace preload repository ref" })
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }

  return {
    source,
    target: `${SANDBOX_WORKSPACE_ROOT}/${repository.name}`,
    mode: "readwrite",
    cleanupPaths: [root],
    metadata: {
      kind: "workspace-preload",
      sourceMode: "repo-backed",
      mountRole: "workspace-preload",
      workspaceRef: repository.name,
      repo: repository.url,
      gitRef: repository.ref,
      preload: {
        type: preload.type,
        slug: preload.slug,
        source: preload.source,
        schema: preload.payload.schema,
        provenance: preload.provenance,
      },
      artifactRef: {
        type: preload.type,
        slug: preload.slug,
        source: preload.source,
        preloadIndex,
        repositoryIndex,
      },
    },
  }
}

function workspacePreloadRepositoryUrlAllowed(url: string): boolean {
  return url.startsWith("https://") || /^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+\.git$/.test(url)
}

async function cleanupRecipeWorkspaces(workspaces: PreparedWorkspaceMount[]): Promise<void> {
  await Promise.all(workspaces.flatMap((workspace) => workspace.cleanupPaths).map((path) => rm(path, { recursive: true, force: true })))
}

export async function cleanupRecipePreparedSources(workspaces: PreparedWorkspaceMount[], extraPlugins: PreparedExtraPlugin[], stagedFiles: PreparedStagedFile[] = [], overlays: PreparedRuntimeOverlay[] = [], dependencyOverlays: PreparedDependencyOverlay[] = [], extraThemes: PreparedExtraTheme[] = []): Promise<void> {
  const cleanupPaths = collectPreparedSourceCleanupPaths(extraPlugins, stagedFiles, overlays, dependencyOverlays, extraThemes)
  await Promise.all([cleanupRecipeWorkspaces(workspaces), ...cleanupPaths.map((path) => rm(path, { recursive: true, force: true }))])
}

export async function prepareRecipeExtraPlugins(recipe: WorkspaceRecipe, recipeDirectory: string): Promise<PreparedExtraPlugin[]> {
  return prepareExtraPlugins(recipeExtraPlugins(recipe), recipeDirectory)
}

export async function prepareExtraPlugins(plugins: readonly WorkspaceRecipeExtraPlugin[], recipeDirectory: string, options: { allowWordPressOrgDownloads?: boolean } = {}): Promise<PreparedExtraPlugin[]> {
  const preparedPlugins: PreparedExtraPlugin[] = []
  try {
    for (const plugin of plugins) {
      const slug = recipeExtraPluginSlug(plugin)
      const sourceRef = recipeExtraPluginSource(plugin)
      const sourceRootRef = sourceRef === BUNDLED_MDI_NATIVE_SOURCE ? BUNDLED_MDI_NATIVE_ARCHIVE : recipeExtraPluginSourceRoot(plugin, recipeDirectory)
      const sourceSubpath = recipeExtraPluginSourceSubpath(plugin, recipeDirectory)
      const resolved = await prepareRecipeSource(sourceRootRef, recipeDirectory, slug, plugin.sha256, options)
      const pluginResolved = {
        ...resolved,
        source: sourceSubpath ? join(resolved.source, sourceSubpath) : resolved.source,
        ...(plugin.sourceRoot !== undefined ? { sourceRoot: plugin.sourceRoot === sourceRootRef ? resolved.source : resolve(recipeDirectory, plugin.sourceRoot) } : {}),
      }
      if (pluginResolved.sourceRoot !== undefined) {
        await assertExtraPluginSourceWithinRoot(pluginResolved.source, pluginResolved.sourceRoot)
      }
      const pluginFile = await resolveRecipeExtraPluginFile(plugin, recipeDirectory)
      const loadAs = plugin.loadAs ?? "plugin"
      const prepared = await prepareComposerAutoloadForPlugin(pluginResolved, slug, sourceRef, plugin.composer, resolved.source)
      await assertPreparedPluginFileExists(prepared.source, pluginFile.slice(slug.length + 1), sourceRef)
      preparedPlugins.push({
        source: prepared.source,
        ...(prepared.sourceRoot !== undefined ? { sourceRoot: prepared.sourceRoot } : {}),
        slug,
        target: pluginTarget(slug, loadAs),
        pluginFile,
        activate: plugin.activate !== false,
        loadAs,
        cleanupPaths: prepared.cleanupPaths,
        provenance: prepared.provenance,
        metadata: {
          ...(plugin.metadata ?? {}),
          ...(sourceSubpath ? { sourceRoot: sourceRootRef, sourceSubpath } : {}),
        },
      })
    }
    return preparedPlugins
  } catch (error) {
    await Promise.all(preparedPlugins.flatMap((plugin) => plugin.cleanupPaths).map((path) => rm(path, { recursive: true, force: true })))
    throw error
  }
}

export async function prepareRecipeExtraThemes(recipe: WorkspaceRecipe, recipeDirectory: string): Promise<PreparedExtraTheme[]> {
  return prepareExtraThemes(recipeExtraThemes(recipe), recipeDirectory)
}

/**
 * Materializes recipe extra_themes through the same local/https_zip/sha256
 * source-resolution layer as prepareExtraPlugins (prepareRecipeSource below),
 * then resolves each theme's style.css contract after materialization -- a
 * remote source cannot be inspected before it is downloaded. Cross-theme
 * checks (child theme Template parents, at-most-one-active) run once every
 * theme in the batch has been materialized and contract-resolved.
 */
export async function prepareExtraThemes(themes: readonly WorkspaceRecipeExtraTheme[], recipeDirectory: string): Promise<PreparedExtraTheme[]> {
  interface ResolvedExtraTheme {
    theme: WorkspaceRecipeExtraTheme
    slug: string
    resolved: PreparedExternalSource
    themeName: string
    template?: string
  }

  const resolvedThemes: ResolvedExtraTheme[] = []
  try {
    if (themes.filter((theme) => theme.activate === true).length > 1) {
      throw new Error("Recipe extra_themes permits at most one active theme")
    }

    const seenSlugs = new Set<string>()
    for (const theme of themes) {
      const slug = recipeExtraThemeSlug(theme)
      if (seenSlugs.has(slug)) {
        throw new Error(`Recipe extra_themes slugs must be unique: ${slug}`)
      }
      seenSlugs.add(slug)

      const sourceRef = recipeExtraThemeSource(theme)
      const sourceRootRef = recipeExtraThemeSourceRoot(theme, recipeDirectory)
      const sourceSubpath = recipeExtraThemeSourceSubpath(theme, recipeDirectory)
      const resolved = await prepareRecipeSource(sourceRootRef, recipeDirectory, slug, theme.sha256)
      const themeResolved = sourceSubpath ? { ...resolved, source: join(resolved.source, sourceSubpath) } : resolved
      const contract = resolveThemeEntrypointContract({ source: themeResolved.source, slug })
      resolvedThemes.push({ theme, slug, resolved: themeResolved, themeName: contract.themeName, template: contract.template })
    }

    const bySlug = new Map(resolvedThemes.map((entry) => [entry.slug, entry]))
    for (const entry of resolvedThemes) {
      if (!entry.template) continue
      const parent = bySlug.get(entry.template)
      if (!parent) {
        throw new Error(`Recipe extra_themes child theme "${entry.slug}" Template parent must also be listed in inputs.extra_themes: ${entry.template}`)
      }
      if (parent.template) {
        throw new Error(`Recipe extra_themes child theme "${entry.slug}" Template parent must be a standalone theme, not itself a child theme: ${entry.template}`)
      }
    }

    return resolvedThemes.map(({ theme, slug, resolved, themeName, template }) => ({
      source: resolved.source,
      slug,
      target: themeTarget(slug),
      activate: theme.activate === true,
      themeName,
      template,
      cleanupPaths: resolved.cleanupPaths,
      provenance: resolved.provenance,
      metadata: theme.metadata,
    }))
  } catch (error) {
    await Promise.all(resolvedThemes.flatMap((entry) => entry.resolved.cleanupPaths).map((path) => rm(path, { recursive: true, force: true })))
    throw error
  }
}

async function prepareComposerAutoloadForPlugin(prepared: PreparedExternalSource, slug: string, sourceRef: string, strategy: WorkspaceRecipeExtraPlugin["composer"], copyRoot = prepared.source): Promise<PreparedExternalSource> {
  if (strategy !== "install") {
    return prepared
  }

  if (prepared.provenance.kind !== "local") {
    throw new Error(`Recipe extra plugin Composer preparation only supports local sources: ${sourceRef}`)
  }

  try {
    const composerJson = await stat(join(prepared.source, "composer.json"))
    if (!composerJson.isFile()) {
      return prepared
    }
  } catch {
    return prepared
  }

  const stagingRoot = await mkdtemp(join(tmpdir(), `wp-codebox-plugin-${slug}-`))
  try {
    const sourceRoot = prepared.sourceRoot === undefined ? copyRoot : await realpath(prepared.sourceRoot)
    const pluginSource = prepared.sourceRoot === undefined ? prepared.source : await realpath(prepared.source)
    const stagedRoot = prepareLocalSourceStageSync({
      source: sourceRoot,
      targetRoot: stagingRoot,
      targetName: slug,
      cleanupRoot: false,
      verbatimSymlinks: prepared.sourceRoot !== undefined,
    }).source
    const stagedSource = join(stagedRoot, relative(sourceRoot, pluginSource))
    if (prepared.sourceRoot !== undefined) await assertExtraPluginSourceWithinRoot(stagedSource, stagedRoot)
    await executeManagedHostCommand({
      ...composerManagedHostCommandConfig({
        cwd: stagedSource,
        allowedCwdRoots: [stagingRoot],
        label: "prepare Composer autoload for recipe extra plugin",
      }),
      cwd: stagedSource,
    })
    await materializeComposerPathRepositoryPackages(stagedSource, stagedRoot)
    await writeComposerInstalledPackageAutoloader(stagedSource)
    return {
      ...prepared,
      source: stagedSource,
      ...(prepared.sourceRoot !== undefined ? { sourceRoot: stagedRoot } : {}),
      cleanupPaths: [...prepared.cleanupPaths, stagingRoot],
      provenance: {
        ...prepared.provenance,
        localPathCategory: "temporary-composer-autoload",
      },
    }
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true })
    const detail = error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.trim() ? error.stderr.trim() : error instanceof Error ? error.message : String(error)
    throw new Error(`Recipe extra plugin source requires Composer autoload but could not be prepared: ${sourceRef}: ${detail}`)
  }
}

export async function materializeComposerPathRepositoryPackages(pluginSource: string, stagedSourceRoot: string): Promise<void> {
  const composer = await readBoundedComposerJson(join(pluginSource, "composer.json"), "root composer.json")
  const installerPaths = composer.extra && typeof composer.extra === "object" && !Array.isArray(composer.extra)
    ? (composer.extra as { "installer-paths"?: unknown })["installer-paths"]
    : undefined
  if (installerPaths === undefined) return
  if (!installerPaths || typeof installerPaths !== "object" || Array.isArray(installerPaths)) {
    throw new Error("Composer extra.installer-paths must be an object")
  }

  const declarations = Object.entries(installerPaths)
  if (declarations.length > MAX_COMPOSER_INSTALLER_PATHS) {
    throw new Error(`Composer extra.installer-paths exceeds ${MAX_COMPOSER_INSTALLER_PATHS} declarations`)
  }

  const pathRepositories = composerPathRepositorySources(composer.repositories, pluginSource, stagedSourceRoot)
  const installedJsonPath = join(pluginSource, "vendor", "composer", "installed.json")
  const installed = composerInstalledPackages(await readBoundedJson(installedJsonPath, "Composer installed.json"))
  if (installed.length > MAX_COMPOSER_INSTALLER_PACKAGES) {
    throw new Error(`Composer installed.json exceeds ${MAX_COMPOSER_INSTALLER_PACKAGES} packages`)
  }
  const installedByName = new Map(installed.map((pkg) => [pkg.name, pkg]))
  const destinations = new Set<string>()
  let selectedPackages = 0

  for (const [template, selectors] of declarations) {
    if (!Array.isArray(selectors) || selectors.length > MAX_COMPOSER_INSTALLER_PACKAGES) {
      throw new Error(`Composer installer path ${template} must select a bounded package-name array`)
    }
    for (const selector of selectors) {
      selectedPackages++
      if (selectedPackages > MAX_COMPOSER_INSTALLER_PACKAGES) {
        throw new Error(`Composer extra.installer-paths exceeds ${MAX_COMPOSER_INSTALLER_PACKAGES} selected packages`)
      }
      if (typeof selector !== "string" || !isComposerPackageName(selector)) {
        throw new Error(`Composer installer path ${template} may only select exact safe package names`)
      }
      const pkg = installedByName.get(selector)
      if (!pkg) throw new Error(`Composer installer path package is not installed: ${selector}`)
      if (pkg.type !== "wordpress-plugin") throw new Error(`Composer installer path package must be type wordpress-plugin: ${selector}`)
      if (pkg.dist?.type !== "path" || typeof pkg.dist.url !== "string") {
        throw new Error(`Composer installer path package must come from a path repository: ${selector}`)
      }

      const repositorySource = composerPathSource(pkg.dist.url, pluginSource, stagedSourceRoot, `package ${selector}`)
      if (!pathRepositories.has(repositorySource)) {
        throw new Error(`Composer installed path package does not match a declared root path repository: ${selector}`)
      }
      const source = composerInstalledPackageSource(pkg, installedJsonPath, join(pluginSource, "vendor"))
      await assertCopyableComposerPackageTree(source)
      await assertCopyableComposerPackageTree(repositorySource)
      await assertComposerPackageMetadata(source, selector, "wordpress-plugin")
      await assertComposerPackageMetadata(repositorySource, selector, "wordpress-plugin")

      const destination = composerInstallerDestination(pluginSource, template, selector, pkg.type)
      if (destinations.has(destination)) throw new Error(`Composer installer paths resolve to a duplicate destination: ${destination}`)
      destinations.add(destination)
      await assertComposerDestinationParents(pluginSource, dirname(destination))
      if (await pathExists(destination)) throw new Error(`Composer installer destination already exists: ${destination}`)
      await mkdir(dirname(destination), { recursive: true })
      await cp(source, destination, { recursive: true, errorOnExist: true, force: false })
    }
  }
}

async function readBoundedComposerJson(path: string, label: string): Promise<Record<string, unknown>> {
  const parsed = await readBoundedJson(path, label)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label} must contain a JSON object`)
  return parsed as Record<string, unknown>
}

async function readBoundedJson(path: string, label: string): Promise<unknown> {
  const metadata = await stat(path)
  if (!metadata.isFile() || metadata.size > 10 * 1024 * 1024) throw new Error(`${label} must be a bounded JSON file`)
  return JSON.parse(await readFile(path, "utf8")) as unknown
}

function composerPathRepositorySources(repositories: unknown, pluginSource: string, stagedSourceRoot: string): Set<string> {
  if (!Array.isArray(repositories) || repositories.length > MAX_COMPOSER_INSTALLER_PACKAGES) {
    throw new Error("Composer path package materialization requires a bounded repositories array")
  }
  const sources = new Set<string>()
  for (const repository of repositories) {
    if (!repository || typeof repository !== "object" || Array.isArray(repository)) continue
    const record = repository as { type?: unknown; url?: unknown; options?: { symlink?: unknown } }
    if (record.type !== "path") continue
    if (typeof record.url !== "string" || record.options?.symlink === true) {
      throw new Error("Composer path repositories must use mirrored relative sources")
    }
    sources.add(composerPathSource(record.url, pluginSource, stagedSourceRoot, "root repository"))
  }
  return sources
}

function composerPathSource(sourceRef: string, pluginSource: string, stagedSourceRoot: string, label: string): string {
  if (!sourceRef || sourceRef.length > 1024 || isAbsolute(sourceRef) || /^[A-Za-z]:[\\/]/.test(sourceRef) || /[*?\0]/.test(sourceRef)) {
    throw new Error(`Composer ${label} path must be a bounded relative path`)
  }
  const source = resolve(pluginSource, sourceRef)
  if (!pathIsInside(stagedSourceRoot, source)) throw new Error(`Composer ${label} path escapes the staged source root`)
  return source
}

function composerInstalledPackageSource(pkg: ComposerInstalledPackage, installedJsonPath: string, vendorRoot: string): string {
  const installPath = pkg["install-path"]
  if (typeof installPath !== "string" || !installPath || installPath.length > 1024 || isAbsolute(installPath) || /^[A-Za-z]:[\\/]/.test(installPath)) {
    throw new Error(`Composer installed package has an unsafe install-path: ${pkg.name}`)
  }
  const source = resolve(dirname(installedJsonPath), installPath)
  if (!pathIsInside(vendorRoot, source) || source === resolve(vendorRoot)) {
    throw new Error(`Composer installed package path escapes vendor: ${pkg.name}`)
  }
  return source
}

function composerInstallerDestination(pluginSource: string, template: string, packageName: string, packageType: string): string {
  if (!template || template.length > 1024 || isAbsolute(template) || /^[A-Za-z]:[\\/]/.test(template) || template.startsWith("\\")) {
    throw new Error(`Composer installer destination must be a bounded relative path: ${template}`)
  }
  const [vendor, name] = packageName.split("/")
  const expanded = template
    .replaceAll("{$vendor}", vendor)
    .replaceAll("{$name}", name)
    .replaceAll("{$type}", packageType)
  if (/\{\$[^}]+\}/.test(expanded)) throw new Error(`Composer installer destination uses an unsupported placeholder: ${template}`)
  let safePath: string
  try {
    safePath = normalizeReviewerSafePath(expanded)
  } catch {
    throw new Error(`Composer installer destination must be a safe relative path: ${template}`)
  }
  const destination = resolve(pluginSource, safePath)
  if (!pathIsInside(pluginSource, destination) || destination === resolve(pluginSource)) {
    throw new Error(`Composer installer destination escapes the staged plugin root: ${template}`)
  }
  return destination
}

async function assertComposerPackageMetadata(source: string, name: string, type: string): Promise<void> {
  const metadata = await readBoundedComposerJson(join(source, "composer.json"), `Composer package metadata for ${name}`)
  if (metadata.name !== name || metadata.type !== type) throw new Error(`Composer package metadata does not match installed package: ${name}`)
}

async function assertCopyableComposerPackageTree(source: string): Promise<void> {
  const sourceMetadata = await lstat(source)
  if (sourceMetadata.isSymbolicLink() || !sourceMetadata.isDirectory()) {
    throw new Error(`Composer path package source is not a safe directory: ${source}`)
  }
  const pending = [source]
  let entries = 0
  while (pending.length > 0) {
    const directory = pending.pop()!
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      entries++
      if (entries > MAX_COMPOSER_PACKAGE_TREE_ENTRIES) throw new Error("Composer path package exceeds the materialization file limit")
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        throw new Error(`Composer path package contains an unsafe filesystem entry: ${entry.name}`)
      }
      if (entry.isDirectory()) pending.push(join(directory, entry.name))
    }
  }
}

async function assertComposerDestinationParents(root: string, destinationParent: string): Promise<void> {
  const relativeParent = relative(resolve(root), resolve(destinationParent))
  let current = resolve(root)
  for (const segment of relativeParent.split("/").filter(Boolean)) {
    current = join(current, segment)
    try {
      const metadata = await lstat(current)
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error(`Composer installer destination parent is unsafe: ${current}`)
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return
      throw error
    }
  }
}

function pathIsInside(root: string, candidate: string): boolean {
  const relativePath = relative(resolve(root), resolve(candidate))
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))
}

async function writeComposerInstalledPackageAutoloader(pluginSource: string): Promise<void> {
  const packageAutoloader = join(pluginSource, "vendor", "autoload_packages.php")
  const existingPackageAutoloader = await pathIsFile(packageAutoloader)
  if (await pathIsFile(packageAutoloader)) {
    await bridgePackageAutoloaderToComposerAutoload(packageAutoloader)
  }

  const installedPath = join(pluginSource, "vendor", "composer", "installed.json")
  if (!await pathIsFile(installedPath)) {
    return
  }
  if (!await pathIsFile(join(pluginSource, "vendor", "composer", "autoload_classmap.php"))) {
    return
  }

  const classmapLoader = `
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
        $wp_codebox_php_ai_client_prefix = 'WordPress' . chr(92) . 'AiClient' . chr(92);
        if (str_starts_with($class, $wp_codebox_php_ai_client_prefix)) {
            return;
        }
        require_once $classmap[$class];
    }, true, true);
}
`
  if (existingPackageAutoloader) {
    const contents = await readFile(packageAutoloader, "utf8")
    if (!contents.includes("$wp_codebox_composer_package_classmap")) {
      await writeFile(packageAutoloader, `${contents.trimEnd()}\n${classmapLoader}`)
    }
    return
  }

  await writeFile(packageAutoloader, `<?php
defined( 'ABSPATH' ) || exit;
require_once __DIR__ . '/autoload.php';
${classmapLoader}
`)
}

async function bridgePackageAutoloaderToComposerAutoload(packageAutoloader: string): Promise<void> {
  const bridge = "require_once __DIR__ . '/autoload.php';"
  const contents = await readFile(packageAutoloader, "utf8")
  if (contents.includes(bridge)) {
    return
  }
  const initCall = "Autoloader::init();"
  const bridged = contents.includes(initCall) ? contents.replace(initCall, `${bridge}\n${initCall}`) : `${contents.trimEnd()}\n${bridge}\n`
  await writeFile(packageAutoloader, bridged)
}

function composerInstalledPackageClassmapPaths(pkg: ComposerInstalledPackage): string[] {
  if (typeof pkg["install-path"] !== "string") {
    return []
  }
  const classmap = pkg.autoload?.classmap
  const entries = Array.isArray(classmap) ? classmap : typeof classmap === "string" ? [classmap] : []
  return entries
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && !isAbsolute(entry) && !entry.includes(".."))
    .map((entry) => `${pkg["install-path"]!.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")}/${entry.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")}`)
}

export async function prepareRecipeDependencyOverlays(recipe: WorkspaceRecipe, recipeDirectory: string, extraPlugins: PreparedExtraPlugin[]): Promise<PreparedDependencyOverlay[]> {
  const overlays: PreparedDependencyOverlay[] = []
  const stagedConsumers = new Set<PreparedExtraPlugin>()
  for (const [index, overlay] of (recipe.inputs?.dependency_overlays ?? []).entries()) {
    overlays.push(await prepareRecipeDependencyOverlay(overlay, recipeDirectory, extraPlugins, stagedConsumers, index))
  }

  return overlays
}

async function prepareRecipeDependencyOverlay(overlay: WorkspaceRecipeDependencyOverlay, recipeDirectory: string, extraPlugins: PreparedExtraPlugin[], stagedConsumers: Set<PreparedExtraPlugin>, index: number): Promise<PreparedDependencyOverlay> {
  if (overlay.kind !== "composer-package") {
    throw new Error(`Unsupported dependency overlay kind: ${overlay.kind}`)
  }
  if (!isComposerPackageName(overlay.package)) {
    throw new Error(`Dependency overlay package must be a safe Composer package name: ${overlay.package}`)
  }

  const consumer = extraPlugins.find((plugin) => plugin.slug === overlay.consumer)
  if (!consumer) {
    throw new Error(`Dependency overlay consumer plugin was not found in inputs.extra_plugins: ${overlay.consumer}`)
  }

  const source = resolve(recipeDirectory, overlay.source)
  await validateExistingDirectoryForOverlay(source, overlay.source)
  const reference = overlay.reference ?? await resolvedGitSourceReference(source)
  const stagingRoot = await mkdtemp(join(tmpdir(), "wp-codebox-dependency-overlay-"))
  const hydratedSource = await prepareComposerBackedSource(source, stagingRoot, `dependency overlay ${overlay.package}`)
  // The overlay is mounted at the consumer's vendor path for the package and is
  // autoloaded through the consumer's committed PSR-4 map, not the override's
  // own. When the consumer records the package under a different PSR-4 source
  // layout than the override ships (e.g. a repo that publishes `src/` but is
  // consumed as `php-transformer/src/`), the mounted class files would sit where
  // the consumer autoloader never looks and the override is silently ignored.
  // Reconcile the staged source so each namespace's classes land at the path the
  // consumer's autoloader resolves, keeping the single vendor-path mount intact.
  // Never mutate the caller's checkout: stage a copy first when the hydrated
  // source is still the original directory.
  const prepared = await reconcileOverlayAutoloadLayout(hydratedSource, source, stagingRoot, consumer.source, overlay.package)
  const preparedSource = prepared.source
  if (reference) {
    await preserveComposerDependencyReference(consumer, overlay.package, reference, stagedConsumers)
    await preserveComposerPackageReference(prepared.packageRoot, overlay.package, reference)
  }
  const target = `${consumer.target}/vendor/${composerPackageVendorPath(overlay.package)}`
  const digest = await directoryContentDigest(preparedSource)

  return {
    source: preparedSource,
    sourceRef: overlay.source,
    ...(reference ? { reference } : {}),
    target,
    package: overlay.package,
    consumer: overlay.consumer,
    type: "directory",
    mode: "readonly",
    cleanupPaths: [stagingRoot],
    metadata: {
      kind: "dependency-overlay",
      index,
      overlayKind: overlay.kind,
      package: overlay.package,
      source: overlay.source,
      ...(reference ? { reference } : {}),
      consumer: overlay.consumer,
      target,
      digest: { sha256: digest },
      ...(overlay.metadata ? { userMetadata: overlay.metadata } : {}),
    },
  }
}

/**
 * Reconcile the overlay with the paths the consumer's committed autoloader
 * resolves for the same package. A common wrapper prefix relocates the complete
 * hydrated package so package-local bootstrap state stays coherent; other PSR-4
 * layout changes retain the existing source-directory relocation.
 */
async function reconcileOverlayAutoloadLayout(hydratedSource: string, originalSource: string, stagingRoot: string, consumerSource: string, packageName: string): Promise<{ source: string; packageRoot: string }> {
  const consumerPsr4 = await composerPackagePsr4FromInstalled(join(consumerSource, "vendor", "composer", "installed.json"), packageName)
  const overridePsr4 = await composerPackagePsr4FromInstalled(join(hydratedSource, "vendor", "composer", "installed.json"), packageName)
    ?? await composerPackagePsr4FromComposerJson(join(hydratedSource, "composer.json"))
  if (!consumerPsr4 || !overridePsr4) {
    return { source: hydratedSource, packageRoot: hydratedSource }
  }

  const moves = new Map<string, string>()
  const layouts: Array<[string, string]> = []
  for (const [namespace, consumerDir] of Object.entries(consumerPsr4)) {
    const overrideDir = overridePsr4[namespace]
    if (undefined === overrideDir) {
      continue
    }
    const from = normalizeOverlayRelativeDir(overrideDir)
    const to = normalizeOverlayRelativeDir(consumerDir)
    if ("" === from || "" === to) {
      continue
    }
    layouts.push([from, to])
    if (from === to) {
      continue
    }
    moves.set(from, to)
  }
  if (0 === moves.size) {
    return { source: hydratedSource, packageRoot: hydratedSource }
  }

  const wrapper = commonOverlayWrapperPrefix(layouts)
  if (wrapper) {
    const effectiveSource = join(stagingRoot, "reconciled-source")
    const packageRoot = join(effectiveSource, wrapper)
    await mkdir(dirname(packageRoot), { recursive: true })
    await cp(hydratedSource, packageRoot, { recursive: true })
    return { source: effectiveSource, packageRoot }
  }

  // Copy into the overlay staging root before moving directories so the caller's
  // checkout is never restructured in place (the hydrated source may still be
  // the original when it already carried a vendor/ directory).
  let effectiveSource = hydratedSource
  if (effectiveSource === originalSource) {
    effectiveSource = join(stagingRoot, "reconciled-source")
    await cp(originalSource, effectiveSource, { recursive: true })
  }

  for (const [from, to] of moves) {
    const fromPath = join(effectiveSource, from)
    const toPath = join(effectiveSource, to)
    if (fromPath === toPath || !await pathIsDirectory(fromPath) || await pathExists(toPath)) {
      continue
    }
    await mkdir(dirname(toPath), { recursive: true })
    await rename(fromPath, toPath)
  }
  return { source: effectiveSource, packageRoot: effectiveSource }
}

function commonOverlayWrapperPrefix(changes: Array<[string, string]>): string | undefined {
  let wrapper: string | undefined
  for (const [from, to] of changes) {
    const suffix = `/${from}`
    if (!to.endsWith(suffix)) {
      return undefined
    }
    const candidate = to.slice(0, -suffix.length)
    if (!candidate || normalizeOverlayRelativeDir(candidate) !== candidate || (wrapper && wrapper !== candidate)) {
      return undefined
    }
    wrapper = candidate
  }
  return wrapper
}

/** @return namespace-prefix -> normalized relative source dir, or undefined. */
async function composerPackagePsr4FromInstalled(installedPath: string, packageName: string): Promise<Record<string, string> | undefined> {
  try {
    const pkg = composerInstalledPackageRecords(JSON.parse(await readFile(installedPath, "utf8"))).find((candidate) => candidate.name === packageName)
    return pkg ? psr4SingleDirMap((pkg as ComposerInstalledPackage).autoload?.["psr-4"]) : undefined
  } catch {
    return undefined
  }
}

async function composerPackagePsr4FromComposerJson(composerPath: string): Promise<Record<string, string> | undefined> {
  try {
    const composer = JSON.parse(await readFile(composerPath, "utf8")) as { autoload?: { "psr-4"?: Record<string, string | string[]> } }
    return psr4SingleDirMap(composer.autoload?.["psr-4"])
  } catch {
    return undefined
  }
}

/** Keep only single-directory PSR-4 mappings; multi-dir prefixes are ambiguous to relocate. */
function psr4SingleDirMap(psr4: Record<string, string | string[]> | undefined): Record<string, string> | undefined {
  if (!psr4) {
    return undefined
  }
  const map: Record<string, string> = {}
  for (const [namespace, dirs] of Object.entries(psr4)) {
    const list = Array.isArray(dirs) ? dirs : [dirs]
    if (1 === list.length && "string" === typeof list[0]) {
      map[namespace] = list[0]
    }
  }
  return Object.keys(map).length > 0 ? map : undefined
}

function normalizeOverlayRelativeDir(dir: string): string {
  const normalized = dir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "")
  return normalized.includes("..") ? "" : normalized
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Capture the clean checkout commit before Composer staging so runtime
 * provenance remains tied to the source revision rather than its staged path.
 */
async function resolvedGitSourceReference(source: string): Promise<string | undefined> {
  try {
    const status = await executeManagedHostCommand({
      command: "git",
      args: ["status", "--porcelain", "--untracked-files=all"],
      cwd: source,
      allowedCwdRoots: [source],
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
      label: "inspect Composer overlay Git source",
    })
    if (status.stdout.trim()) {
      return undefined
    }

    const revision = await executeManagedHostCommand({
      command: "git",
      args: ["rev-parse", "--verify", "HEAD"],
      cwd: source,
      allowedCwdRoots: [source],
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
      label: "resolve Composer overlay Git revision",
    })
    const reference = revision.stdout.trim()
    return /^[a-f0-9]{40,64}$/i.test(reference) ? reference : undefined
  } catch {
    return undefined
  }
}

async function preserveComposerDependencyReference(consumer: PreparedExtraPlugin, packageName: string, reference: string, stagedConsumers: Set<PreparedExtraPlugin>): Promise<void> {
  const installedJson = join(consumer.source, "vendor", "composer", "installed.json")
  if (!await composerInstalledJsonHasPackage(installedJson, packageName)) {
    return
  }

  if (!stagedConsumers.has(consumer)) {
    const stagingRoot = await mkdtemp(join(tmpdir(), `wp-codebox-dependency-consumer-${consumer.slug}-`))
    const copyRoot = await realpath(consumer.sourceRoot ?? consumer.source)
    const stagedRoot = join(stagingRoot, basename(copyRoot))
    const sourceSubpath = relative(copyRoot, await realpath(consumer.source))
    const stagedSource = join(stagedRoot, sourceSubpath)
    consumer.cleanupPaths.push(stagingRoot)
    await cp(copyRoot, stagedRoot, { recursive: true, verbatimSymlinks: consumer.sourceRoot !== undefined })
    if (consumer.sourceRoot !== undefined) await assertExtraPluginSourceWithinRoot(stagedSource, stagedRoot)
    consumer.source = stagedSource
    if (consumer.sourceRoot !== undefined) consumer.sourceRoot = stagedRoot
    stagedConsumers.add(consumer)
  }

  await writeComposerDependencyReference(join(consumer.source, "vendor", "composer", "installed.json"), packageName, reference)
  await writeComposerInstalledPhpReference(join(consumer.source, "vendor", "composer", "installed.php"), packageName, reference)
}

async function preserveComposerPackageReference(source: string, packageName: string, reference: string): Promise<void> {
  await writeComposerDependencyReference(join(source, "vendor", "composer", "installed.json"), packageName, reference)
  await writeComposerInstalledPhpReference(join(source, "vendor", "composer", "installed.php"), packageName, reference)
}

async function composerInstalledJsonHasPackage(path: string, packageName: string): Promise<boolean> {
  try {
    return composerInstalledPackageRecords(JSON.parse(await readFile(path, "utf8"))).some((pkg) => pkg.name === packageName)
  } catch {
    return false
  }
}

async function writeComposerDependencyReference(path: string, packageName: string, reference: string): Promise<void> {
  const installed = JSON.parse(await readFile(path, "utf8")) as unknown
  const pkg = composerInstalledPackageRecords(installed).find((candidate) => candidate.name === packageName)
  if (!pkg) {
    return
  }
  pkg.source = { ...(isRecord(pkg.source) ? pkg.source : {}), reference }
  await writeFile(path, `${JSON.stringify(installed, null, 2)}\n`)
}

async function writeComposerInstalledPhpReference(path: string, packageName: string, reference: string): Promise<void> {
  if (!await pathIsFile(path)) {
    return
  }
  const contents = await readFile(path, "utf8")
  const packageStart = contents.search(new RegExp(`['\"]${escapeRegExp(packageName)}['\"]\\s*=>\\s*array\\s*\\(`))
  if (packageStart < 0) {
    return
  }
  const before = contents.slice(0, packageStart)
  const entry = contents.slice(packageStart)
  const packageEntryEnd = composerInstalledPhpPackageEntryEnd(entry, packageName)
  if (packageEntryEnd === undefined) {
    return
  }
  const packageEntry = entry.slice(0, packageEntryEnd)
  const remainingEntries = entry.slice(packageEntryEnd)
  const updatedEntry = packageEntry.replace(/(['"]reference['"]\s*=>\s*)(?:NULL|null|'[^']*'|"[^"]*")/, `$1'${reference}'`)
  if (updatedEntry !== packageEntry) {
    await writeFile(path, before + updatedEntry + remainingEntries)
    return
  }

  // Composer may omit an unavailable reference entirely. Add it to this
  // package record so InstalledVersions exposes the clean overlay revision.
  const entryWithReference = packageEntry.replace(
    new RegExp(`((?:['"]${escapeRegExp(packageName)}['"]\\s*=>\\s*array\\s*\\(\\s*))`),
    `$1'reference' => '${reference}',\n`,
  )
  if (entryWithReference !== packageEntry) {
    await writeFile(path, before + entryWithReference + remainingEntries)
  }
}

function composerInstalledPhpPackageEntryEnd(entry: string, packageName: string): number | undefined {
  const header = new RegExp(`['"]${escapeRegExp(packageName)}['"]\\s*=>\\s*array\\s*\\(`).exec(entry)
  if (!header || header.index === undefined) {
    return undefined
  }

  const openingParenthesis = header.index + header[0].lastIndexOf("(")
  let depth = 0
  let quote = ""
  for (let index = openingParenthesis; index < entry.length; index++) {
    const character = entry[index]
    if (quote) {
      if (character === "\\") {
        index++
      } else if (character === quote) {
        quote = ""
      }
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
    } else if (character === "(") {
      depth++
    } else if (character === ")" && --depth === 0) {
      return index + 1
    }
  }
  return undefined
}

function composerInstalledPackageRecords(installed: unknown): Array<Record<string, unknown> & { name?: string }> {
  if (Array.isArray(installed)) {
    return installed.filter(isRecord)
  }
  return isRecord(installed) && Array.isArray(installed.packages) ? installed.packages.filter(isRecord) : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export async function prepareRecipeStagedFiles(recipe: WorkspaceRecipe, recipeDirectory: string): Promise<PreparedStagedFile[]> {
  const stagedFiles: PreparedStagedFile[] = []
  for (const [index, stagedFile] of (recipe.inputs?.stagedFiles ?? []).entries()) {
    const originalSource = resolve(recipeDirectory, stagedFile.source)
    const type = await stagedFileMountType(originalSource)
    const stagingRoot = await mkdtemp(join(tmpdir(), "wp-codebox-staged-file-"))
    const staged = prepareLocalSourceStageSync({
      source: originalSource,
      sourceRef: stagedFile.source,
      targetRoot: stagingRoot,
      recipeDirectory,
      excludeNames: [],
    })
    const provenance = stagedFileProvenance(stagedFile, recipeDirectory)
    stagedFiles.push({
      source: staged.source,
      originalSource,
      sourceRef: stagedFile.source,
      target: stagedFile.target,
      type,
      mode: stagedFile.mode ?? "readwrite",
      cleanupPaths: staged.cleanupPaths,
      provenance,
      metadata: {
        kind: "staged-file",
        index,
        source: provenance,
        ...(stagedFile.metadata ?? {}),
      },
    })
  }

  for (const [index, sourcePackage] of (recipe.inputs?.sourcePackages ?? []).entries()) {
    stagedFiles.push(await prepareRecipeSourcePackage(sourcePackage, recipeDirectory, index))
  }

  return stagedFiles
}

async function prepareRecipeSourcePackage(sourcePackage: WorkspaceRecipeSourcePackage, recipeDirectory: string, index: number): Promise<PreparedStagedFile> {
  const compiled = compileSourcePackage(sourcePackage)
  const originalSource = resolve(recipeDirectory, sourcePackage.source)
  const sourceStat = await stat(originalSource)
  if (!sourceStat.isDirectory()) {
    throw new Error(`Recipe sourcePackages entries must point to directories: ${sourcePackage.source}`)
  }

  const stagingRoot = await mkdtemp(join(tmpdir(), "wp-codebox-source-package-"))
  const stagedSource = join(stagingRoot, compiled.name)
  await copySourcePackageDirectory(originalSource, stagedSource, sourcePackage.allow ?? [], sourcePackage.deny ?? [])
  const digest = await directoryContentDigest(stagedSource)
  const provenance = localPreparedSourceProvenance(sourcePackage.source, recipeDirectory)
  const provenancePayload: SourcePackageProvenance = {
    schema: "wp-codebox/source-package-provenance/v1",
    name: compiled.name,
    source: provenance,
    target: compiled.stagedFile.target,
    allow: sourcePackage.allow ?? [],
    deny: sourcePackage.deny ?? [],
    digest: { sha256: digest },
    materializedAt: new Date().toISOString(),
  }
  await writeFile(join(stagedSource, ".wp-codebox-source-package.json"), `${JSON.stringify(provenancePayload, null, 2)}\n`)

  return {
    source: stagedSource,
    originalSource,
    sourceRef: sourcePackage.source,
    target: compiled.stagedFile.target,
    type: "directory",
    mode: "readonly",
    cleanupPaths: [stagingRoot],
    provenance,
    metadata: {
      kind: "source-package",
      index,
      name: compiled.name,
      target: compiled.stagedFile.target,
      source: provenance,
      filters: { allow: sourcePackage.allow ?? [], deny: sourcePackage.deny ?? [] },
      digest: { sha256: digest },
      provenanceFile: ".wp-codebox-source-package.json",
      ...(sourcePackage.metadata ? { userMetadata: sourcePackage.metadata } : {}),
    },
  }
}

async function copySourcePackageDirectory(sourceRoot: string, targetRoot: string, allow: string[], deny: string[]): Promise<void> {
  const excludedNames = new Set(DEFAULT_PREPARED_SOURCE_EXCLUDE_NAMES)
  await cp(sourceRoot, targetRoot, {
    recursive: true,
    filter: (entry) => {
      const relativePath = relative(sourceRoot, entry).replace(/\\/g, "/")
      if (!relativePath) {
        return true
      }
      if (excludedNames.has(basename(entry))) {
        return false
      }
      return sourcePackagePathAllowed(relativePath, allow, deny)
    },
  })
}

export async function prepareRecipeRuntimeOverlays(recipe: WorkspaceRecipe, recipeDirectory: string): Promise<PreparedRuntimeOverlay[]> {
  const overlays: PreparedRuntimeOverlay[] = []
  for (const [index, overlay] of (recipe.runtime?.overlays ?? []).entries()) {
    const descriptor = runtimeOverlayDescriptor(overlay)
    if (!descriptor) {
      throw new Error(`Unsupported runtime overlay: ${overlay.kind}/${overlay.library}/${overlay.strategy}`)
    }

    const prepared = descriptor.prepare
      ? await descriptor.prepare(overlay, recipeDirectory, index)
      : await prepareDeclaredRuntimeOverlayPack(overlay, recipeDirectory, index, descriptor.defaultTarget)
    overlays.push(prepared)
  }

  return overlays
}

async function prepareDeclaredRuntimeOverlayPack(overlay: WorkspaceRecipeRuntimeOverlay, recipeDirectory: string, index: number, defaultTarget: string): Promise<PreparedRuntimeOverlay> {
  const source = resolve(recipeDirectory, overlay.source)
  await validateExistingDirectoryForOverlay(source, overlay.source)
  const target = overlay.target ?? defaultTarget
  const digest = await directoryContentDigest(source)

  return {
    source,
    target,
    type: "directory",
    mode: "readonly",
    cleanupPaths: [],
    metadata: {
      kind: "runtime-overlay",
      index,
      overlayKind: overlay.kind,
      library: overlay.library,
      strategy: overlay.strategy,
      source: overlay.source,
      target,
      preparedPath: source,
      preparedPathKind: "local",
      digest: { sha256: digest },
      ...(overlay.bundle ? { bundle: overlay.bundle } : {}),
      ...(overlay.metadata ? { userMetadata: overlay.metadata } : {}),
    },
  }
}

async function preparePhpAiClientOverlay(overlay: WorkspaceRecipeRuntimeOverlay, recipeDirectory: string, index: number): Promise<PreparedRuntimeOverlay> {
  const source = resolve(recipeDirectory, overlay.source)
  await validateExistingDirectoryForOverlay(source, overlay.source)
  const stagingRoot = await mkdtemp(join(tmpdir(), "wp-codebox-overlay-php-ai-client-"))
  const bundle = join(stagingRoot, "wp-includes", "php-ai-client")
  const srcTarget = join(bundle, "src")
  const thirdPartyTarget = join(bundle, "third-party")
  await mkdir(srcTarget, { recursive: true })
  await mkdir(thirdPartyTarget, { recursive: true })

  const preparedSource = await prepareComposerBackedSource(source, stagingRoot, `runtime overlay ${overlay.kind}/${overlay.library}/${overlay.strategy}`)
  const scopedRoot = await scopePhpAiClientSource(preparedSource, stagingRoot)
  const packages = await composerInstalledPackagesFromSource(preparedSource)
  const namespacePrefixes = dependencyNamespacePrefixes(packages)
  await scopePhpAiClientSourceDependencyReferences(join(scopedRoot, "src"), namespacePrefixes)
  await cp(join(scopedRoot, "src"), srcTarget, { recursive: true })
  await copyScopedComposerDependencies(packages, scopedRoot, thirdPartyTarget)
  await scopePhpAiClientSourceDependencyReferences(thirdPartyTarget, namespacePrefixes)
  await prunePhpAiClientThirdParty(thirdPartyTarget)
  await writePhpAiClientAutoload(bundle)
  const digest = await directoryContentDigest(bundle)

  return {
    source: bundle,
    target: overlay.target ?? PHP_AI_CLIENT_RUNTIME_OVERLAY_TARGET,
    type: "directory",
    mode: "readonly",
    cleanupPaths: [stagingRoot],
    metadata: {
      kind: "runtime-overlay",
      index,
      overlayKind: overlay.kind,
      library: overlay.library,
      strategy: overlay.strategy,
      source: overlay.source,
      target: overlay.target ?? PHP_AI_CLIENT_RUNTIME_OVERLAY_TARGET,
      preparedPath: bundle,
      preparedPathKind: "ephemeral",
      digest: { sha256: digest },
      ...(overlay.metadata ? { userMetadata: overlay.metadata } : {}),
    },
  }
}

registerRuntimeOverlayDescriptor({
  kind: "bundled-library",
  library: "php-ai-client",
  strategy: "wordpress-scoped-bundle",
  defaultTarget: PHP_AI_CLIENT_RUNTIME_OVERLAY_TARGET,
  prepare: preparePhpAiClientOverlay,
})

async function prepareComposerBackedSource(source: string, stagingRoot: string, label: string): Promise<string> {
  if (await pathIsDirectory(join(source, "vendor"))) {
    return source
  }

  if (!await pathIsFile(join(source, "composer.json"))) {
    throw new Error(`Composer-backed ${label} source has no vendor directory and no composer.json for dependency hydration: ${source}`)
  }

  const composer = await resolveComposerCommand()
  if (!composer) {
    throw new Error(`Composer-backed ${label} source has no vendor directory, and Composer is not available to hydrate dependencies. Run composer install in ${source}, or install Composer on PATH before running WP Codebox.`)
  }

  const staged = prepareLocalSourceStageSync({
    source,
    targetRoot: stagingRoot,
    targetName: "composer-source",
    cleanupRoot: false,
    excludeNames: ["vendor"],
  })
  const hydratedSource = staged.source

  try {
    await executeManagedHostCommand({
      ...composerManagedHostCommandConfig({
        cwd: hydratedSource,
        allowedCwdRoots: [stagingRoot],
        args: ["install", "--working-dir", hydratedSource, "--no-dev", "--no-interaction", "--no-progress", "--prefer-dist", "--classmap-authoritative"],
        label: `hydrate Composer-backed ${label}`,
      }),
      command: composer,
      cwd: hydratedSource,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Composer-backed ${label} dependency hydration failed for ${source}. Run composer install in that checkout or inspect Composer output. ${message}`)
  }

  if (!await pathIsFile(join(hydratedSource, "vendor", "composer", "installed.json"))) {
    throw new Error(`Composer-backed ${label} dependency hydration completed without vendor/composer/installed.json: ${source}`)
  }

  return hydratedSource
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function pathIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function resolveComposerCommand(): Promise<string> {
  try {
    await executeManagedHostCommand({ command: "composer", args: ["--version"], cwd: process.cwd(), env: composerManagedHostEnv(), allowedCwdRoots: [process.cwd()], timeoutMs: 10_000, maxOutputBytes: 64 * 1024, label: "detect Composer" })
    return "composer"
  } catch {
    return ""
  }
}

async function validateExistingDirectoryForOverlay(source: string, sourceRef: string): Promise<void> {
  try {
    const result = await stat(source)
    if (result.isDirectory()) {
      return
    }
  } catch {
    // Throw a stable message below.
  }

  throw new Error(`Runtime overlay source must be an existing directory: ${sourceRef}`)
}

async function scopePhpAiClientSource(source: string, stagingRoot: string): Promise<string> {
  const scoperPath = await resolvePhpScoper(stagingRoot)
  const configPath = join(stagingRoot, "scoper.inc.php")
  const scopedRoot = join(stagingRoot, "scoped")
  await writeFile(configPath, phpAiClientScoperConfig())
  await executeManagedHostCommand({
    command: "php",
    args: [scoperPath, "add-prefix", "--working-dir", source, "--config", configPath, "--output-dir", scopedRoot, "--force", "--no-interaction"],
    cwd: stagingRoot,
    allowedCwdRoots: [stagingRoot, source],
    maxOutputBytes: 1024 * 1024 * 10,
    label: "scope PHP source",
  })
  return scopedRoot
}

export async function resolvePhpScoper(stagingRoot: string): Promise<string> {
  const configured = process.env.WP_CODEBOX_PHP_SCOPER_PHAR
  if (configured) {
    return configured
  }

  const cachedPath = phpScoperCachePath()
  if (await pathIsFile(cachedPath)) {
    return cachedPath
  }

  await mkdir(dirname(cachedPath), { recursive: true })
  let lastError: unknown
  for (let attempt = 1; attempt <= PHP_SCOPER_DOWNLOAD_ATTEMPTS; attempt++) {
    if (await pathIsFile(cachedPath)) {
      return cachedPath
    }

    const downloadPath = join(dirname(cachedPath), `php-scoper-${process.pid}-${Date.now()}-${attempt}.phar.tmp`)
    try {
      await executeManagedHostCommand({
        command: "curl",
        args: ["-fsSL", "--retry", "2", "--retry-delay", "2", "--retry-connrefused", "--connect-timeout", "20", PHP_SCOPER_URL, "-o", downloadPath],
        cwd: stagingRoot,
        allowedCwdRoots: [stagingRoot],
        timeoutMs: PHP_SCOPER_DOWNLOAD_TIMEOUT_MS,
        maxOutputBytes: 1024 * 1024,
        label: `download php-scoper (attempt ${attempt}/${PHP_SCOPER_DOWNLOAD_ATTEMPTS})`,
      })
      await rename(downloadPath, cachedPath)
      return cachedPath
    } catch (error) {
      lastError = error
      await unlink(downloadPath).catch(() => undefined)
    }
  }

  const stagedFallbackPath = join(stagingRoot, "php-scoper.phar")
  if (await pathIsFile(stagedFallbackPath)) {
    await copyFile(stagedFallbackPath, cachedPath).catch(() => undefined)
    return stagedFallbackPath
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function phpScoperCachePath(): string {
  const cacheRoot = process.env.WP_CODEBOX_PHP_SCOPER_CACHE_DIR
    ?? process.env.WP_CODEBOX_CACHE_DIR
    ?? (process.env.XDG_CACHE_HOME ? join(process.env.XDG_CACHE_HOME, "wp-codebox") : undefined)
    ?? (process.env.HOME ? join(process.env.HOME, ".cache", "wp-codebox") : undefined)
    ?? join(tmpdir(), "wp-codebox-cache")

  return join(cacheRoot, "php-scoper", PHP_SCOPER_VERSION, "php-scoper.phar")
}

function phpAiClientScoperConfig(): string {
  return `<?php
use Isolated\\Symfony\\Component\\Finder\\Finder;

return array(
	'prefix' => 'WordPress\\\\AiClientDependencies',
	'finders' => array(
		Finder::create()
			->files()
			->ignoreVCS( true )
			->notName( '/LICENSE|.*\\.md|.*\\.dist|Makefile/' )
			->exclude( array( 'composer', 'doc', 'test', 'test_old', 'tests', 'Tests', 'vendor-bin' ) )
			->in( 'vendor' ),
		Finder::create()
			->files()
			->ignoreVCS( true )
			->name( '*.php' )
			->in( 'src' ),
	),
	'exclude-namespaces' => array(
		'WordPress\\\\AiClient',
	),
	'exclude-files' => array(),
	'exclude-constants' => array(
		'/^ABSPATH$/',
		'/^WPINC$/',
	),
	'exclude-functions' => array(),
	'patchers' => array(
		static function ( string $file_path, string $prefix, string $contents ): string {
			if ( false === strpos( $file_path, 'php-http/discovery' ) ) {
				return $contents;
			}

			$external_namespaces = array(
				'GuzzleHttp',
				'Http\\\\Adapter',
				'Http\\\\Client\\\\Curl',
				'Http\\\\Client\\\\Socket',
				'Http\\\\Client\\\\Buzz',
				'Http\\\\Client\\\\React',
				'Buzz',
				'Nyholm',
				'Laminas',
				'Symfony\\\\Component\\\\HttpClient',
				'Phalcon\\\\Http',
				'Slim\\\\Psr7',
				'Kriswallsmith',
			);

			foreach ( $external_namespaces as $ns ) {
				$escaped_ns     = preg_quote( $ns, '/' );
				$escaped_prefix = preg_quote( $prefix, '/' );
				$contents       = preg_replace( '/([\\'\"])' . $escaped_prefix . '\\\\\\\\' . $escaped_ns . '/', '$1' . $ns, $contents );
				$contents       = preg_replace( '/([\\'\"])' . $escaped_prefix . '\\\\' . $escaped_ns . '/', '$1' . $ns, $contents );
			}

			return $contents;
		},
	),
);
`
}

async function composerInstalledPackagesFromSource(source: string): Promise<ComposerInstalledPackage[]> {
  const installedPath = join(source, "vendor", "composer", "installed.json")
  let installed: unknown
  try {
    installed = JSON.parse(await readFile(installedPath, "utf8"))
  } catch (error) {
    throw new Error(`php-ai-client overlay requires Composer dependencies at vendor/composer/installed.json: ${error instanceof Error ? error.message : String(error)}`)
  }

  return composerInstalledPackages(installed)
}

async function copyScopedComposerDependencies(packages: ComposerInstalledPackage[], scopedRoot: string, thirdPartyTarget: string): Promise<void> {
  for (const pkg of packages) {
    if (pkg.name === "wordpress/php-ai-client") {
      continue
    }
    for (const [namespacePrefix, sourceDirs] of Object.entries(pkg.autoload?.["psr-4"] ?? {})) {
      const namespacePath = namespacePrefix.replace(/\\/g, "/").replace(/\/+$/, "")
      for (const sourceDir of Array.isArray(sourceDirs) ? sourceDirs : [sourceDirs]) {
        const packageSource = join(scopedRoot, "vendor", pkg.name, String(sourceDir).replace(/\/+$/, ""))
        try {
          const result = await stat(packageSource)
          if (!result.isDirectory()) {
            continue
          }
        } catch {
          continue
        }
        await cp(packageSource, join(thirdPartyTarget, namespacePath), { recursive: true })
      }
    }
  }
}

function dependencyNamespacePrefixes(packages: ComposerInstalledPackage[]): string[] {
  const prefixes = new Set<string>()
  for (const pkg of packages) {
    if (pkg.name === "wordpress/php-ai-client") {
      continue
    }
    for (const prefix of Object.keys(pkg.autoload?.["psr-4"] ?? {})) {
      if (prefix && !prefix.startsWith("WordPress\\AiClient\\")) {
        prefixes.add(prefix)
      }
    }
  }
  return [...prefixes].sort((a, b) => b.length - a.length)
}

async function scopePhpAiClientSourceDependencyReferences(sourceDirectory: string, namespacePrefixes: string[]): Promise<void> {
  for (const entry of await readdir(sourceDirectory, { withFileTypes: true })) {
    const path = join(sourceDirectory, entry.name)
    if (entry.isDirectory()) {
      await scopePhpAiClientSourceDependencyReferences(path, namespacePrefixes)
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(".php")) {
      continue
    }
    const original = await readFile(path, "utf8")
    const transformed = scopeNamespaceReferences(original, namespacePrefixes)
    if (transformed !== original) {
      await writeFile(path, transformed)
    }
  }
}

function scopeNamespaceReferences(contents: string, namespacePrefixes: string[]): string {
  let transformed = contents
  for (const namespacePrefix of namespacePrefixes) {
    const normalized = namespacePrefix.replace(/\\+$/, "\\")
    const namespaceName = normalized.replace(/\\+$/, "")
    const scoped = `WordPress\\AiClientDependencies\\${normalized}`
    const scopedNamespaceName = `WordPress\\AiClientDependencies\\${namespaceName}`
    const escaped = escapeRegExp(normalized)
    const escapedNamespaceName = escapeRegExp(namespaceName)
    transformed = transformed
      .replace(new RegExp(`namespace\\s+${escapedNamespaceName}\\s*;`, "g"), `namespace ${scopedNamespaceName};`)
      .replace(new RegExp(`([^A-Za-z0-9_\\\\])\\\\${escaped}`, "g"), (_match, prefix: string) => `${prefix}\\${scoped}`)
      .replace(new RegExp(`([^A-Za-z0-9_\\\\])${escaped}`, "g"), (_match, prefix: string) => `${prefix}${scoped}`)
  }
  return transformed
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

interface ComposerInstalledPackage {
  name: string
  type?: string
  dist?: { type?: string; url?: string }
  "install-path"?: string
  autoload?: { "psr-4"?: Record<string, string | string[]>; classmap?: string | string[] }
}

function composerInstalledPackages(installed: unknown): ComposerInstalledPackage[] {
  if (!installed || typeof installed !== "object") {
    throw new Error("Composer installed.json is not an object")
  }
  const data = installed as { packages?: unknown; [key: number]: unknown }
  const packages = Array.isArray(data.packages) ? data.packages : Array.isArray(installed) ? installed : undefined
  if (!packages) {
    throw new Error("Composer installed.json format is unsupported")
  }
  return packages.filter((pkg): pkg is ComposerInstalledPackage => Boolean(pkg && typeof pkg === "object" && typeof (pkg as ComposerInstalledPackage).name === "string"))
}

async function prunePhpAiClientThirdParty(thirdPartyTarget: string): Promise<void> {
  const removePaths = [
    "Http/Discovery/Composer",
    "Http/Client",
    "Http/Promise",
    "Http/Discovery/HttpClientDiscovery.php",
    "Http/Discovery/HttpAsyncClientDiscovery.php",
    "Http/Discovery/MessageFactoryDiscovery.php",
    "Http/Discovery/UriFactoryDiscovery.php",
    "Http/Discovery/StreamFactoryDiscovery.php",
    "Http/Discovery/NotFoundException.php",
    "Http/Discovery/Psr17Factory.php",
    "Http/Discovery/Psr18Client.php",
    "Http/Discovery/Strategy/MockClientStrategy.php",
    "Psr/EventDispatcher/ListenerProviderInterface.php",
    "Psr/EventDispatcher/StoppableEventInterface.php",
    "Psr/SimpleCache/CacheException.php",
    "Psr/SimpleCache/InvalidArgumentException.php",
  ]
  await Promise.all(removePaths.map((path) => rm(join(thirdPartyTarget, path), { recursive: true, force: true })))
}

async function writePhpAiClientAutoload(bundle: string): Promise<void> {
  await writeFile(join(bundle, "autoload.php"), `<?php
/**
 * Autoloader for the bundled PHP AI Client library.
 *
 * Generated by WP Codebox runtime overlay preparation.
 */

spl_autoload_register(
	static function ( $class_name ) {
		$client_prefix     = 'WordPress\\\\AiClient\\\\';
		$client_prefix_len = 19;
		$scoped_prefix     = 'WordPress\\\\AiClientDependencies\\\\';
		$scoped_prefix_len = 31;
		$base_dir          = __DIR__;

		if ( 0 === strncmp( $class_name, $client_prefix, $client_prefix_len ) ) {
			$relative_class = substr( $class_name, $client_prefix_len );
			$file           = $base_dir . '/src/' . str_replace( '\\\\', '/', $relative_class ) . '.php';
			if ( file_exists( $file ) ) {
				require $file;
			}
			return;
		}

		if ( 0 === strncmp( $class_name, $scoped_prefix, $scoped_prefix_len ) ) {
			$relative_class = substr( $class_name, $scoped_prefix_len );
			$file           = $base_dir . '/third-party/' . str_replace( '\\\\', '/', $relative_class ) . '.php';
			if ( file_exists( $file ) ) {
				require $file;
			}
		}
	}
);
`)
}

async function directoryContentDigest(directory: string): Promise<string> {
  const hash = createHash("sha256")
  await hashDirectory(directory, directory, hash)
  return hash.digest("hex")
}

async function hashDirectory(root: string, directory: string, hash: ReturnType<typeof createHash>): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const path = join(directory, entry.name)
    const relativePath = relative(root, path).replace(/\\/g, "/")
    if (entry.isDirectory()) {
      hash.update(`dir:${relativePath}\n`)
      await hashDirectory(root, path, hash)
    } else if (entry.isFile()) {
      hash.update(`file:${relativePath}\n`)
      hash.update(await readFile(path))
      hash.update("\n")
    }
  }
}

export async function stagedFileMountType(source: string): Promise<MountSpec["type"]> {
  return recipeMountType(source)
}

export async function recipeMountType(source: string, explicitType?: MountSpec["type"]): Promise<MountSpec["type"]> {
  if (explicitType === "directory" || explicitType === "file") {
    return explicitType
  }

  const result = await stat(source)
  if (result.isDirectory()) {
    return "directory"
  }
  if (result.isFile()) {
    return "file"
  }

  throw new Error(`Recipe mount source must be a file or directory: ${source}`)
}

export function stagedFileProvenance(stagedFile: WorkspaceRecipeStagedFile, recipeDirectory: string): RecipeStagedFileProvenance {
  return localPreparedSourceProvenance(stagedFile.source, recipeDirectory)
}

async function assertPreparedPluginFileExists(sourceDirectory: string, pluginFileRelativeToSource: string, sourceRef: string): Promise<void> {
  try {
    const result = await stat(join(sourceDirectory, pluginFileRelativeToSource))
    if (result.isFile()) {
      return
    }
  } catch {
    // Throw a stable message below.
  }

  throw new Error(`Recipe extra plugin source did not contain expected plugin file ${pluginFileRelativeToSource}: ${sourceRef}`)
}

async function prepareRecipeSource(sourceRef: string, recipeDirectory: string, slug: string, expectedSha256?: string, options: { allowWordPressOrgDownloads?: boolean } = {}): Promise<PreparedExternalSource> {
  const source = recipeSource(sourceRef, expectedSha256)
  if (source.type === "local") {
    const localPath = resolve(recipeDirectory, sourceRef)
    if (sourceRef.toLowerCase().endsWith(".zip")) {
      const [policyIssue] = evaluateZipSourcePolicy(source, expectedSha256)
      if (policyIssue) {
        throw new Error(policyIssue.message)
      }
      const preparedZip = await prepareLocalZipSource(localPath, slug, source.expectedSha256)
      return {
        source: await extractedPluginSourceDirectory(preparedZip.extractDirectory, slug),
        cleanupPaths: [preparedZip.root],
        provenance: {
          ...recipeSourceProvenance(source, recipeDirectory),
          digest: { sha256: preparedZip.digest, ...(source.expectedSha256 ? { expected: source.expectedSha256, verified: true } : {}) },
        },
      }
    }
    return {
      source: localPath,
      cleanupPaths: [],
      provenance: recipeSourceProvenance(source, recipeDirectory),
    }
  }

  const [policyIssue] = evaluateSourcePolicy(source, expectedSha256, { networkDownloadsAllowed: options.allowWordPressOrgDownloads === true && source.type === "wporg_plugin_zip" })
  if (policyIssue) {
    throw new Error(policyIssue.message)
  }

  const preparedZip = await prepareZipSource(source, slug, recipeRedirectSource)

  return {
    source: await extractedPluginSourceDirectory(preparedZip.extractDirectory, slug),
    cleanupPaths: [preparedZip.root],
    provenance: {
      ...recipeSourceProvenance(source, recipeDirectory),
      digest: { sha256: preparedZip.digest, ...(source.expectedSha256 ? { expected: source.expectedSha256, verified: true } : {}) },
      policy: sourcePolicySnapshot(source.host),
      localPathCategory: "temporary-download",
    },
  }
}

async function extractedPluginSourceDirectory(extractDirectory: string, slug: string): Promise<string> {
  const slugDirectory = join(extractDirectory, slug)
  try {
    const result = await stat(slugDirectory)
    if (result.isDirectory()) {
      return slugDirectory
    }
  } catch {
    // Fall through to generic zip layout.
  }

  return extractDirectory
}

async function prepareRecipeWorkspace(workspace: WorkspaceRecipeWorkspace, recipeDirectory: string, slug: string): Promise<PreparedWorkspaceSource> {
  const directory = await mkdtemp(join(tmpdir(), `wp-codebox-workspace-${slug}-`))
  let baselineDirectory: string | undefined
  try {
    baselineDirectory = await mkdtemp(join(tmpdir(), `wp-codebox-workspace-baseline-${slug}-`))
    if (workspace.seed.type === "directory") {
      const source = resolve(recipeDirectory, workspace.seed.source ?? "")
      await copyWorkspaceSeedDirectory(source, directory, workspace.seed.excludePaths)
      await copyWorkspaceSeedDirectory(source, baselineDirectory, workspace.seed.excludePaths)
      await ensureStandaloneGitPrimary(directory)
      return { source: directory, baselineSource: baselineDirectory, cleanupPaths: [directory, baselineDirectory] }
    }

    if (workspace.seed.type === "theme_scaffold") {
      await writeThemeScaffold(directory, slug, workspace.seed.name ?? titleFromSlug(slug))
      await writeThemeScaffold(baselineDirectory, slug, workspace.seed.name ?? titleFromSlug(slug))
      return { source: directory, baselineSource: baselineDirectory, cleanupPaths: [directory, baselineDirectory] }
    }

    await writePluginScaffold(directory, slug, workspace.seed.name ?? titleFromSlug(slug))
    await writePluginScaffold(baselineDirectory, slug, workspace.seed.name ?? titleFromSlug(slug))
    return { source: directory, baselineSource: baselineDirectory, cleanupPaths: [directory, baselineDirectory] }
  } catch (error) {
    await Promise.all([directory, baselineDirectory].filter((path): path is string => Boolean(path)).map((path) => rm(path, { recursive: true, force: true })))
    throw error
  }
}

async function ensureStandaloneGitPrimary(directory: string): Promise<void> {
  const gitPath = join(directory, ".git")
  try {
    const gitStat = await stat(gitPath)
    if (gitStat.isDirectory()) {
      return
    }

    await rm(gitPath, { force: true })
  } catch {
    // No Git metadata was copied; initialize a sandbox-local primary below.
  }

  await executeManagedHostCommand({ command: "git", args: ["init", "--quiet"], cwd: directory, allowedCwdRoots: [directory], label: "initialize standalone workspace git repository" })
}

export function defaultWorkspaceTarget(workspace: WorkspaceRecipeWorkspace, slug: string): string {
  if (workspace.seed.type === "theme_scaffold") {
    return `/wordpress/wp-content/themes/${slug}`
  }

  if (workspace.seed.type === "plugin_scaffold") {
    return `/wordpress/wp-content/plugins/${slug}`
  }

  if (workspace.target) {
    return workspace.target
  }

  return `${SANDBOX_WORKSPACE_ROOT}/${slug}`
}

async function writePluginScaffold(directory: string, slug: string, name: string): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${slug}.php`), `<?php
/**
 * Plugin Name: ${name}
 * Description: WP Codebox seeded plugin workspace.
 * Version: 0.1.0
 */

defined( 'ABSPATH' ) || exit;

add_action( 'init', static function (): void {
	do_action( '${slug.replace(/-/g, "_")}_loaded' );
} );
`)
  await writeFile(join(directory, "README.md"), `# ${name}

Seeded by WP Codebox.
`)
}

async function writeThemeScaffold(directory: string, slug: string, name: string): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "style.css"), `/*
Theme Name: ${name}
Description: WP Codebox seeded theme workspace.
Version: 0.1.0
*/
`)
  await writeFile(join(directory, "index.php"), `<?php
?><main id="site-content"><h1><?php bloginfo( 'name' ); ?></h1></main>
`)
  await writeFile(join(directory, "README.md"), `# ${name}

Seeded by WP Codebox.
`)
}

function titleFromSlug(slug: string): string {
  return slug.split(/[-_]+/).filter(Boolean).map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`).join(" ")
}

export function recipeExtraPlugins(recipe: WorkspaceRecipe): WorkspaceRecipeExtraPlugin[] {
  return recipe.inputs?.extra_plugins ?? []
}

export function recipeExtraThemes(recipe: WorkspaceRecipe): WorkspaceRecipeExtraTheme[] {
  return recipe.inputs?.extra_themes ?? []
}

export function recipeSource(sourceRef: string, expectedSha256?: string): ParsedRecipeSource {
  if (sourceRef === BUNDLED_MDI_NATIVE_SOURCE) {
    return { type: "local", resolvedUrl: BUNDLED_MDI_NATIVE_ARCHIVE, host: "", ...(expectedSha256 ? { expectedSha256: expectedSha256.toLowerCase() } : {}) }
  }
  let url: URL
  try {
    url = new URL(sourceRef)
  } catch {
    return { type: "local", resolvedUrl: sourceRef, host: "", ...(expectedSha256 ? { expectedSha256: expectedSha256.toLowerCase() } : {}) }
  }

  if (url.protocol !== "https:") {
    throw new Error(`External recipe sources must use https:// URLs: ${sourceRef}`)
  }

  if (!url.pathname.toLowerCase().endsWith(".zip")) {
    throw new Error(`External recipe sources must point to .zip archives: ${sourceRef}`)
  }

  if (url.hostname === "downloads.wordpress.org" && url.pathname.startsWith("/plugin/")) {
    const filename = basename(url.pathname)
    const match = filename.match(/^([A-Za-z0-9_-]+)\./)
    return { type: "wporg_plugin_zip", resolvedUrl: url.toString(), host: url.hostname, ...(expectedSha256 ? { expectedSha256: expectedSha256.toLowerCase() } : {}), ...(match ? { wporgSlug: match[1] } : {}) }
  }

  return { type: "https_zip", resolvedUrl: url.toString(), host: url.hostname, ...(expectedSha256 ? { expectedSha256: expectedSha256.toLowerCase() } : {}) }
}

export function recipeRedirectSource(source: ParsedRecipeSource, finalSourceRef: string, headers?: Headers): ParsedRecipeSource {
  if (finalSourceRef === source.resolvedUrl) {
    return source
  }

  let url: URL
  try {
    url = new URL(finalSourceRef)
  } catch (error) {
    throw new Error(`Recipe source redirected to an invalid URL: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (url.protocol !== "https:") {
    throw new Error(`Recipe source redirected to a non-HTTPS URL: ${finalSourceRef}`)
  }

  const disposition = [headers?.get("content-disposition") ?? "", url.searchParams.get("response-content-disposition") ?? "", url.searchParams.get("rscd") ?? ""].join("\n")
  const finalPathIsZip = url.pathname.toLowerCase().endsWith(".zip")
  const finalNameIsZip = /filename\*?\s*=.*\.zip(?:[\s"']|$)/i.test(decodeURIComponent(disposition))
  if (!finalPathIsZip && !finalNameIsZip) {
    throw new Error(`Recipe source redirected to a URL that does not identify a zip archive: ${finalSourceRef}`)
  }

  return {
    ...source,
    resolvedUrl: url.toString(),
    host: url.hostname,
  }
}

export function recipeSourceProvenance(source: ParsedRecipeSource, recipeDirectory: string): RecipeSourceProvenance {
  if (source.type === "local") {
    return {
      kind: "local",
      original: source.resolvedUrl,
      localPathCategory: resolve(recipeDirectory, source.resolvedUrl).startsWith(recipeDirectory) ? "recipe-relative" : undefined,
    }
  }

  return {
    kind: source.type,
    original: source.resolvedUrl,
    resolvedUrl: source.resolvedUrl,
    ...(source.expectedSha256 ? { digest: { sha256: source.expectedSha256, expected: source.expectedSha256, verified: false } } : {}),
    policy: sourcePolicySnapshot(source.host),
  }
}

/**
 * Shared shape backing recipe source resolution for every external-source
 * recipe input (extra_plugins, extra_themes, ...). The slug/source-root/
 * subpath resolution rules are identical across inputs; only the input name
 * used in error messages and the input-specific fields (pluginFile/loadAs/
 * composer for plugins, activate for themes) differ.
 */
interface RecipeExternalSourceRef {
  source?: string
  sourcePath?: string
  sourceRoot?: string
  sourceSubpath?: string
  sourceSubdir?: string
  originalSource?: string
  slug?: string
  mountSlug?: string
  sha256?: string
}

function resolveExternalSourceRef(ref: RecipeExternalSourceRef, inputName: string): string {
  if (ref.source !== undefined) {
    return ref.source
  }
  if (ref.sourcePath !== undefined) {
    return ref.sourcePath
  }
  throw new Error(`Recipe ${inputName} entries must include source or sourcePath`)
}

function resolveExternalSourceSlug(ref: RecipeExternalSourceRef, inputName: string): string {
  if (ref.mountSlug) {
    return ref.mountSlug
  }

  if (ref.slug) {
    return ref.slug
  }

  const sourceRef = resolveExternalSourceRef(ref, inputName)
  const source = recipeSource(sourceRef, ref.sha256)
  if (source.wporgSlug) {
    return source.wporgSlug
  }

  if (source.type !== "local") {
    throw new Error(`External ${inputName} sources require mountSlug or slug when it cannot be inferred from a WordPress.org plugin URL: ${sourceRef}`)
  }

  return basename(resolve(sourceRef))
}

function resolveExternalSourceRoot(ref: RecipeExternalSourceRef, inputName: string, recipeDirectory = "."): string {
  if (ref.sourcePath) {
    return ref.sourcePath
  }

  if (ref.sourceRoot && externalSourceRootContainsSource(ref, inputName, ref.sourceRoot, recipeDirectory)) {
    return ref.sourceRoot
  }

  return ref.originalSource ?? resolveExternalSourceRef(ref, inputName)
}

function resolveExternalSourceSubpath(ref: RecipeExternalSourceRef, inputName: string, recipeDirectory: string): string {
  const explicitSubpath = ref.sourceSubdir ?? ref.sourceSubpath
  const declaredSourceRoot = ref.sourcePath ?? ref.sourceRoot
  if (explicitSubpath && declaredSourceRoot && externalSourceRootContainsSource(ref, inputName, declaredSourceRoot, recipeDirectory)) {
    return normalizeExternalSourceSubpath(explicitSubpath, inputName)
  }

  const sourceRoot = resolveExternalSourceRoot(ref, inputName, recipeDirectory)
  const sourceRef = resolveExternalSourceRef(ref, inputName)
  if (sourceRoot === sourceRef) {
    return ""
  }

  if (!externalSourceRootContainsSource(ref, inputName, sourceRoot, recipeDirectory)) {
    return ""
  }
  const relativePath = relative(resolve(recipeDirectory, sourceRoot), resolve(recipeDirectory, sourceRef))
  return relativePath ? normalizeReviewerSafePath(relativePath) : ""
}

function externalSourceRootContainsSource(ref: RecipeExternalSourceRef, inputName: string, sourceRoot: string, recipeDirectory: string): boolean {
  return pathIsWithinRoot(resolve(recipeDirectory, resolveExternalSourceRef(ref, inputName)), resolve(recipeDirectory, sourceRoot))
}

function normalizeExternalSourceSubpath(value: string, inputName: string): string {
  const rootMarker = value.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  if (rootMarker === ".") {
    return ""
  }
  const normalized = normalizeReviewerSafePath(value)
  if (!normalized || normalized === "." || normalized.startsWith("../") || normalized.includes("/../") || isAbsolute(normalized)) {
    throw new Error(`Recipe ${inputName} sourceSubdir/sourceSubpath must be a safe relative directory: ${value}`)
  }
  return normalized
}

export function recipeExtraPluginSlug(plugin: WorkspaceRecipeExtraPlugin): string {
  return resolveExternalSourceSlug(plugin, "extra_plugins")
}

export function recipeExtraPluginSource(plugin: WorkspaceRecipeExtraPlugin): string {
  return resolveExternalSourceRef(plugin, "extra_plugins")
}

export function recipeExtraPluginSourceRoot(plugin: WorkspaceRecipeExtraPlugin, recipeDirectory = "."): string {
  if (plugin.sourceRoot !== undefined) {
    if (!externalSourceRootContainsSource(plugin, "extra_plugins", plugin.sourceRoot, recipeDirectory)) {
      throw new Error("Plugin sourceRoot must contain the mount source.")
    }
    if (plugin.sourcePath && !pathIsWithinRoot(resolve(recipeDirectory, plugin.sourcePath), resolve(recipeDirectory, plugin.sourceRoot))) {
      throw new Error("Plugin sourceRoot must contain the mount sourcePath.")
    }
  }
  return resolveExternalSourceRoot(plugin, "extra_plugins", recipeDirectory)
}

export async function assertExtraPluginSourceWithinRoot(source: string, sourceRoot: string): Promise<void> {
  const [resolvedSource, resolvedRoot] = await Promise.all([realpath(source), realpath(sourceRoot)])
  if (!pathIsWithinRoot(resolvedSource, resolvedRoot)) {
    throw new Error("Plugin sourceRoot must contain the mount source after resolving symlinks.")
  }
}

export function recipeExtraPluginSourceSubpath(plugin: WorkspaceRecipeExtraPlugin, recipeDirectory: string): string {
  return resolveExternalSourceSubpath(plugin, "extra_plugins", recipeDirectory)
}

export function normalizeRecipeExtraPluginSourceSubpath(value: string): string {
  return normalizeExternalSourceSubpath(value, "extra_plugins")
}

export function recipeExtraPluginFile(plugin: WorkspaceRecipeExtraPlugin): string {
  const slug = recipeExtraPluginSlug(plugin)
  return plugin.pluginFile ?? `${slug}/${slug}.php`
}

export function recipeExtraThemeSlug(theme: WorkspaceRecipeExtraTheme): string {
  return resolveExternalSourceSlug(theme, "extra_themes")
}

export function recipeExtraThemeSource(theme: WorkspaceRecipeExtraTheme): string {
  return resolveExternalSourceRef(theme, "extra_themes")
}

export function recipeExtraThemeSourceRoot(theme: WorkspaceRecipeExtraTheme, recipeDirectory = "."): string {
  return resolveExternalSourceRoot(theme, "extra_themes", recipeDirectory)
}

export function recipeExtraThemeSourceSubpath(theme: WorkspaceRecipeExtraTheme, recipeDirectory: string): string {
  return resolveExternalSourceSubpath(theme, "extra_themes", recipeDirectory)
}

export function themeTarget(slug: string): string {
  return `/wordpress/wp-content/themes/${slug}`
}

export function pluginTarget(slug: string, loadAs: PreparedExtraPlugin["loadAs"]): string {
  if (loadAs === "mu-plugin") {
    return `/wordpress/wp-content/mu-plugins/contained-runtime/${slug}`
  }

  return `/wordpress/wp-content/plugins/${slug}`
}

export function isComposerPackageName(value: string): boolean {
  return /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(value)
}

export function composerPackageVendorPath(packageName: string): string {
  if (!isComposerPackageName(packageName)) {
    throw new Error(`Composer package name is not safe for a vendor path: ${packageName}`)
  }

  return packageName
}

export async function resolveRecipeExtraPluginFile(plugin: WorkspaceRecipeExtraPlugin, recipeDirectory: string): Promise<string> {
  const slug = recipeExtraPluginSlug(plugin)
  if (plugin.pluginFile) {
    return plugin.pluginFile
  }

  const sourceRef = recipeExtraPluginSource(plugin)
  const source = recipeSource(sourceRef, plugin.sha256)
  if (source.type === "local") {
    const sourceRoot = resolve(recipeDirectory, recipeExtraPluginSourceRoot(plugin, recipeDirectory))
    const sourceSubpath = recipeExtraPluginSourceSubpath(plugin, recipeDirectory)
    const pluginSource = sourceSubpath ? join(sourceRoot, sourceSubpath) : resolve(recipeDirectory, sourceRef)
    return resolvePluginEntrypointContract({ source: pluginSource, slug, loadAs: plugin.loadAs }).pluginFile
  }

  return `${slug}/${slug}.php`
}

export function activeExtraPluginFiles(extraPlugins: BootActivePluginCandidate[]): string[] {
  return extraPlugins
    .filter((plugin) => plugin.loadAs === "plugin" && plugin.activate !== false)
    .map((plugin) => plugin.pluginFile)
}

export function recipeBlueprintWithBootActivePlugins(blueprint: unknown, _extraPlugins: BootActivePluginCandidate[]): unknown {
  return blueprint ?? { steps: [] }
}

export function installMuPluginsCode(extraPlugins: PreparedExtraPlugin[]): string | null {
  const muPlugins = extraPlugins
    .filter((plugin) => plugin.loadAs === "mu-plugin")
    .map((plugin) => plugin.pluginFile)

  if (muPlugins.length === 0) {
    return null
  }

  return `$plugins = ${JSON.stringify(muPlugins)};
$runtime_dir = WPMU_PLUGIN_DIR . '/contained-runtime';
if (!is_dir(WPMU_PLUGIN_DIR) && !mkdir(WPMU_PLUGIN_DIR, 0777, true) && !is_dir(WPMU_PLUGIN_DIR)) {
    throw new RuntimeException('Could not create mu-plugins directory.');
}
if (!is_dir($runtime_dir)) {
    throw new RuntimeException('WP Codebox runtime mu-plugin directory is not mounted.');
}
$loader = WPMU_PLUGIN_DIR . '/contained-runtime-loader.php';
$lines = array(
    '<?php',
    '/**',
    ' * Plugin Name: WP Codebox Runtime Loader',
    ' * Description: Loads WP Codebox runtime substrate as must-use plugins.',
    ' */',
    '',
    "defined( 'ABSPATH' ) || exit;",
    '',
);
foreach ($plugins as $plugin) {
    if ('' === $plugin || str_starts_with($plugin, '/') || str_contains($plugin, '..') || !str_ends_with($plugin, '.php')) {
        throw new RuntimeException('Unsafe WP Codebox runtime mu-plugin entry.');
    }
    $plugin_file = $runtime_dir . '/' . $plugin;
    if (!file_exists($plugin_file)) {
        throw new RuntimeException(sprintf('WP Codebox runtime mu-plugin is not mounted: %s', $plugin));
    }
    $lines[] = "require_once WPMU_PLUGIN_DIR . '/contained-runtime/" . str_replace("'", "\\'", $plugin) . "';";
}
if (false === file_put_contents($loader, implode("\\n", $lines) . "\\n")) {
    throw new RuntimeException('Could not write WP Codebox runtime mu-plugin loader.');
}
echo wp_json_encode(array('command' => 'install-mu-plugins', 'plugins' => $plugins, 'loader' => $loader), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);`
}

export function installPluginComposerAutoloadersCode(extraPlugins: PreparedExtraPlugin[]): string | null {
  const plugins = extraPlugins
    .filter((plugin) => plugin.loadAs === "plugin" && plugin.activate)
    .map((plugin) => plugin.pluginFile)

  if (plugins.length === 0) {
    return null
  }

  return `$plugins = ${JSON.stringify(plugins)};
$autoloaders = array();
if (!is_dir(WPMU_PLUGIN_DIR) && !mkdir(WPMU_PLUGIN_DIR, 0777, true) && !is_dir(WPMU_PLUGIN_DIR)) {
    throw new RuntimeException('Could not create mu-plugins directory.');
}
$loader = WPMU_PLUGIN_DIR . '/wp-codebox-composer-autoloaders.php';
$lines = array(
    '<?php',
    '/**',
    ' * Plugin Name: WP Codebox Composer Autoloaders',
    ' * Description: Preloads Composer autoloaders for mounted WP Codebox plugins.',
    ' */',
    '',
    "defined( 'ABSPATH' ) || exit;",
    '',
);
foreach ($plugins as $plugin) {
    if ('' === $plugin || str_starts_with($plugin, '/') || str_contains($plugin, '..') || !str_ends_with($plugin, '.php')) {
        throw new RuntimeException('Unsafe WP Codebox Composer autoloader plugin entry.');
    }
    $plugin_dir = dirname($plugin);
    if ('.' === $plugin_dir || '' === $plugin_dir) {
        throw new RuntimeException('WP Codebox Composer autoloader plugin entry must include a directory.');
    }
    $package_autoload = WP_PLUGIN_DIR . '/' . $plugin_dir . '/vendor/autoload_packages.php';
    if (is_file($package_autoload)) {
        $autoload_path = $plugin_dir . '/vendor/autoload_packages.php';
        $autoloaders[] = $autoload_path;
        $lines[] = "require_once WP_PLUGIN_DIR . '/" . str_replace("'", "\\'", $autoload_path) . "';";
        continue;
    }
    $autoload = WP_PLUGIN_DIR . '/' . $plugin_dir . '/vendor/autoload.php';
    if (is_file($autoload)) {
        $autoload_path = $plugin_dir . '/vendor/autoload.php';
        $autoloaders[] = $autoload_path;
        $lines[] = "require_once WP_PLUGIN_DIR . '/" . str_replace("'", "\\'", $autoload_path) . "';";
    }
}
if (false === file_put_contents($loader, implode("\n", $lines) . "\n")) {
    throw new RuntimeException('Could not write WP Codebox Composer autoloader loader.');
}
echo wp_json_encode(array('command' => 'install-composer-autoloaders', 'plugins' => $plugins, 'autoloaders' => $autoloaders, 'loader' => $loader), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);`
}
