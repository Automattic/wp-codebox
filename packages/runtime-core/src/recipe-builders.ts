import type { RuntimePreviewSpec, RuntimeWorkerCount, RuntimeWordPressInstallMode, WorkspaceRecipe, WorkspaceRecipeExtraPlugin, WorkspaceRecipeExtraTheme, WorkspaceRecipeMount, WorkspaceRecipePHPWasmExtensionManifest, WorkspaceRecipeRuntimeBackendPackage, WorkspaceRecipeRuntimeService, WorkspaceRecipeStep } from "./runtime-contracts.js"
import { commandArg, commandJsonArg, commandStringListArg } from "./command-codecs.js"
export { buildRuntimePackageRunRecipe, CODEBOX_RUN_RUNTIME_PACKAGE_ABILITY, RUNTIME_PACKAGE_ARTIFACT_DECLARATION_SCHEMA, RUNTIME_PACKAGE_EXECUTION_INPUT_SCHEMA, RUNTIME_PACKAGE_EXECUTION_RESULT_SCHEMA, RUNTIME_PACKAGE_OUTPUT_PROJECTION_SCHEMA, runtimePackageExecutionInput, type RuntimePackageArtifactDeclaration, type RuntimePackageExecutionInput, type RuntimePackageOutputProjection, type RuntimePackageRunRecipeOptions } from "./runtime-package-execution.js"
export { RUNTIME_PACKAGE_DIAGNOSTIC_SCHEMA, RUNTIME_PACKAGE_RESULT_SCHEMA, RUNTIME_PACKAGE_TASK_SCHEMA, normalizeRuntimePackageResult, normalizeRuntimePackageTask, validateRuntimePackageTask, type RuntimePackageDiagnostic, type RuntimePackageResult, type RuntimePackageTask } from "./runtime-package-contracts.js"
import { normalizeSharedMounts } from "./mount-primitives.js"
import { DEFAULT_WORDPRESS_VERSION } from "./runtime-defaults.js"
import { resolvePluginEntrypointContract } from "./component-contracts.js"

type JsonObject = Record<string, unknown>

export interface NormalizeRecipeMountsOptions {
  defaultMode?: WorkspaceRecipeMount["mode"]
}

export interface WordPressPhpunitRecipeOptions {
  wordpressVersion?: string
  phpVersion?: string
  workers?: RuntimeWorkerCount
  databaseType?: "sqlite" | "mysql" | "mdi-native"
  wordpressInstallMode?: RuntimeWordPressInstallMode
  blueprint?: unknown
  extensions?: WorkspaceRecipePHPWasmExtensionManifest[]
  backendPackage?: WorkspaceRecipeRuntimeBackendPackage
  preview?: RuntimePreviewSpec
  mounts?: WorkspaceRecipeMount[]
  services?: WorkspaceRecipeRuntimeService[]
  extra_plugins?: WorkspaceRecipeExtraPlugin[]
  /**
   * Theme dependencies, same shape as recipe `inputs.extra_themes`. Themes are
   * mounted under wp-content/themes/<slug>; the `activate: true` theme becomes
   * the active theme for the managed PHPUnit bootstrap so its functions.php
   * (and its parent's, for child themes) loads before component tests run.
   */
  extra_themes?: WorkspaceRecipeExtraTheme[]
  pluginSource?: string
  pluginSlug: string
  cwd?: string
  selectedTestFile?: string
  changedTestFiles?: string[]
  discoveryOnly?: boolean
  env?: JsonObject
  wpConfigDefines?: JsonObject
  autoloadFile?: string
  projectAutoloadFile?: string
  testsDir?: string
  testRoot?: string
  phpunitXml?: string
  dependencyMounts?: string[]
  bootstrapFiles?: string[]
  preloadFiles?: string[]
  phpunitArgs?: string[]
  bootstrapMode?: "managed" | "project" | (string & {})
  projectBootstrap?: string
  multisite?: boolean
  prepareSteps?: WorkspaceRecipeStep[]
}

export interface WordPressBenchRecipeOptions {
  wordpressVersion?: string
  blueprint?: unknown
  mounts?: WorkspaceRecipeMount[]
  extra_plugins?: WorkspaceRecipeExtraPlugin[]
  componentId?: string
  pluginSlug: string
  iterations?: number
  warmupIterations?: number
  dependencySlugs?: string[]
  env?: JsonObject
  wpConfigDefines?: JsonObject
  bootstrapFiles?: string[]
  workloads?: unknown[]
  scenarioIds?: string[]
  lifecycle?: JsonObject
  resetPolicy?: JsonObject
  prepareSteps?: WorkspaceRecipeStep[]
  postSteps?: WorkspaceRecipeStep[]
}

export function normalizeRecipeMounts(mounts: readonly WorkspaceRecipeMount[] = [], options: NormalizeRecipeMountsOptions = {}): WorkspaceRecipeMount[] {
  return normalizeSharedMounts(mounts, { defaultMode: options.defaultMode ?? "readwrite", label: "Recipe mount" })
}

export function buildWordPressPhpunitRecipe(options: WordPressPhpunitRecipeOptions): WorkspaceRecipe {
  const pluginSlug = requiredPluginSlug(options.pluginSlug, "buildWordPressPhpunitRecipe")
  const pluginTarget = `/wordpress/wp-content/plugins/${pluginSlug}`
  const autoloadFile = options.autoloadFile ?? (options.bootstrapMode === "project" ? "" : "/wp-codebox-vendor/autoload.php")
  const services = phpunitRuntimeServices(options.databaseType, options.services)
  const extraPlugins = normalizeExtraPlugins(options.extra_plugins)
  const extraThemes = normalizeExtraThemes(options.extra_themes)
  if (options.databaseType === "mdi-native") {
    const nativePlugin = nativeMdiPlugin(extraPlugins)
    const nativeIndex = extraPlugins.findIndex((plugin) => plugin.slug === "markdown-database-integration")
    if (nativeIndex === -1) {
      extraPlugins.push(nativePlugin)
    } else {
      extraPlugins[nativeIndex] = nativePlugin
    }
  }

  return {
    schema: "wp-codebox/workspace-recipe/v1",
    runtime: {
      wp: options.wordpressVersion ?? DEFAULT_WORDPRESS_VERSION,
      ...(options.databaseType === "mdi-native" ? { databaseSetup: "custom-drop-in" as const } : {}),
      ...(options.phpVersion ? { phpVersion: options.phpVersion } : {}),
      ...(options.workers !== undefined ? { workers: options.workers } : {}),
      ...(options.wordpressInstallMode ? { wordpressInstallMode: options.wordpressInstallMode } : {}),
      blueprint: blueprintWithMultisite(options.blueprint ?? { steps: [] }, (options.multisite ?? false) && options.databaseType !== "mysql"),
      ...(options.preview || options.multisite ? { preview: multisitePreview(options.preview, options.multisite ?? false) } : {}),
      ...(options.extensions?.length ? { extensions: options.extensions } : {}),
      ...(options.backendPackage ? { backendPackage: options.backendPackage } : {}),
    },
    inputs: {
      extra_plugins: extraPlugins,
      ...(extraThemes.length > 0 ? { extra_themes: extraThemes } : {}),
      ...(services.length > 0 ? { services } : {}),
      mounts: normalizeRecipeMounts([
        ...(options.pluginSource ? [{ source: options.pluginSource, target: pluginTarget } satisfies WorkspaceRecipeMount] : []),
        ...(options.mounts ?? []),
      ]),
    },
    workflow: {
      ...(options.prepareSteps && options.prepareSteps.length > 0 ? { before: normalizeRecipeSteps(options.prepareSteps, "prepareSteps") } : {}),
      steps: [{
        command: "wordpress.phpunit",
        args: [
          commandArg("plugin-slug", pluginSlug),
          commandArg("cwd", options.cwd ?? pluginTarget),
          commandArg("test-file", options.selectedTestFile ?? ""),
          commandJsonArg("changed-tests-json", options.changedTestFiles ?? []),
          commandArg("discovery-only", options.discoveryOnly ? "1" : ""),
          commandJsonArg("env-json", options.env ?? {}),
          commandJsonArg("wp-config-defines-json", options.wpConfigDefines ?? {}),
          commandArg("autoload-file", autoloadFile),
          commandArg("autoload-file-role", autoloadFile ? "harness" : ""),
          commandArg("project-autoload-file", options.projectAutoloadFile ?? ""),
          commandArg("tests-dir", options.testsDir ?? "/wp-codebox-vendor/wp-phpunit/wp-phpunit"),
          commandArg("test-root", options.testRoot ?? `${pluginTarget}/tests`),
          commandArg("phpunit-xml", options.phpunitXml ?? `${pluginTarget}/phpunit.xml.dist`),
          commandArg("phpunit-xml-default", options.phpunitXml === undefined ? "1" : ""),
          commandStringListArg("dependency-mounts", options.dependencyMounts ?? []),
          commandJsonArg("dependency-plugins-json", phpunitDependencyPlugins(options.dependencyMounts ?? [], extraPlugins)),
          ...(extraThemes.length > 0 ? [commandJsonArg("dependency-themes-json", phpunitDependencyThemes(extraThemes))] : []),
          commandJsonArg("bootstrap-files-json", options.bootstrapFiles ?? []),
          commandJsonArg("preload-files-json", options.preloadFiles ?? []),
          commandJsonArg("phpunit-args-json", options.phpunitArgs ?? []),
          commandArg("bootstrap-mode", options.bootstrapMode ?? "managed"),
          commandArg("project-bootstrap", options.projectBootstrap ?? ""),
          commandArg("multisite", options.multisite ? "1" : "0"),
          ...(options.databaseType ? [commandArg("database-type", options.databaseType)] : []),
        ],
      }],
    },
  }
}

function phpunitDependencyPlugins(mounts: readonly string[], plugins: readonly WorkspaceRecipeExtraPlugin[]): Array<{ path: string; pluginFile: string; activate: boolean; loadAs: "plugin" | "mu-plugin" }> {
  return mounts.map((path) => {
    const normalized = path.replace(/\/+$/g, "")
    const slug = normalized.slice(normalized.lastIndexOf("/") + 1)
    const plugin = plugins.find((candidate) => candidate.slug === slug || candidate.mountSlug === slug)
    const loadAs = plugin?.loadAs === "mu-plugin" ? "mu-plugin" : "plugin"
    const pluginFile = plugin
      ? resolvePluginEntrypointContract({ source: plugin.source ?? plugin.sourcePath ?? "", slug, pluginFile: plugin.pluginFile, loadAs }).pluginFile
      : `${slug}/${slug}.php`
    return {
      path: loadAs === "mu-plugin" ? `/wordpress/wp-content/mu-plugins/contained-runtime/${slug}` : path,
      pluginFile,
      activate: plugin?.activate !== false,
      loadAs,
    }
  })
}

export interface PhpunitDependencyTheme {
  slug: string
  path: string
  activate: boolean
}

/**
 * Projects recipe extra_themes into the managed PHPUnit bootstrap contract.
 * Slugs follow the recipe source contract: mountSlug, then slug, then the
 * local source directory basename.
 */
export function phpunitDependencyThemes(themes: readonly WorkspaceRecipeExtraTheme[]): PhpunitDependencyTheme[] {
  if (themes.filter((theme) => theme.activate === true).length > 1) {
    throw new Error("buildWordPressPhpunitRecipe extra_themes permits at most one active theme")
  }
  const seen = new Set<string>()
  return themes.map((theme, index) => {
    const slug = phpunitDependencyThemeSlug(theme, index)
    if (seen.has(slug)) {
      throw new Error(`buildWordPressPhpunitRecipe extra_themes slugs must be unique: ${slug}`)
    }
    seen.add(slug)
    return { slug, path: `/wordpress/wp-content/themes/${slug}`, activate: theme.activate === true }
  })
}

function phpunitDependencyThemeSlug(theme: WorkspaceRecipeExtraTheme, index: number): string {
  const explicit = theme.mountSlug ?? theme.slug
  const inferred = explicit ?? (theme.source ?? theme.sourcePath ?? "")
    .replace(/[?#].*$/, "")
    .replace(/[\\/]+$/g, "")
    .split(/[\\/]/)
    .pop()
  const slug = (inferred ?? "").trim()
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(slug)) {
    throw new Error(`buildWordPressPhpunitRecipe extra_themes[${index}] requires a theme directory slug (set slug or mountSlug): ${slug || "<empty>"}`)
  }
  return slug
}

function nativeMdiPlugin(plugins: readonly WorkspaceRecipeExtraPlugin[]): WorkspaceRecipeExtraPlugin {
  const candidates = plugins.filter((plugin) => plugin.slug === "markdown-database-integration")
  if (candidates.length > 1) {
    throw new Error("mdi-native accepts at most one markdown-database-integration extra plugin source")
  }
  const candidate = candidates[0]
  if (candidate) {
    if (candidate.loadAs !== undefined && candidate.loadAs !== "plugin") {
      throw new Error("mdi-native markdown-database-integration source must use loadAs=plugin")
    }
    return {
      ...candidate,
      slug: "markdown-database-integration",
      pluginFile: "markdown-database-integration/markdown-database-integration.php",
      activate: false,
      metadata: {
        ...candidate.metadata,
        phase: "pre-install",
        databaseDropIn: true,
      },
    }
  }
  return {
    source: "wp-codebox:mdi-native",
    sha256: "f359e454849341fc929be308220254c603cf15d2650c1a9e7037372b5de59ac4",
    slug: "markdown-database-integration",
    pluginFile: "markdown-database-integration/markdown-database-integration.php",
    activate: false,
    metadata: { phase: "pre-install", databaseDropIn: true, revision: "4cf0a57f68e002f665d3ac195cd86c89dd748e05" },
  }
}

function phpunitRuntimeServices(databaseType: WordPressPhpunitRecipeOptions["databaseType"], services: WorkspaceRecipeRuntimeService[] = []): WorkspaceRecipeRuntimeService[] {
  if (databaseType !== undefined && databaseType !== "sqlite" && databaseType !== "mysql" && databaseType !== "mdi-native") {
    throw new Error(`Unsupported PHPUnit database type: ${databaseType}`)
  }
  if (databaseType !== "mysql") {
    return services
  }

  const mysqlIndex = services.findIndex((service) => service.kind === "mysql")
  const canonicalOutputs = { host: "DB_HOST", port: "DB_PORT", username: "DB_USER", password: "DB_PASSWORD", database: "DB_NAME" }
  if (mysqlIndex === -1) {
    return [...services, { id: "wordpress-database", kind: "mysql", outputs: canonicalOutputs }]
  }

  return services.map((service, index) => index === mysqlIndex ? { ...service, outputs: mergeCanonicalMysqlOutputs(service.outputs, canonicalOutputs) } : service)
}

function mergeCanonicalMysqlOutputs(outputs: WorkspaceRecipeRuntimeService["outputs"], canonicalOutputs: Record<string, string>): WorkspaceRecipeRuntimeService["outputs"] {
  const canonicalTargets = new Map(Object.entries(canonicalOutputs).map(([output, target]) => [target, output]))
  for (const [output, value] of Object.entries(outputs)) {
    for (const target of outputTargets(value)) {
      const canonicalOutput = canonicalTargets.get(target)
      if (canonicalOutput && canonicalOutput !== output) {
        throw new Error(`MySQL service output ${output} conflicts with canonical ${canonicalOutput} binding ${target}`)
      }
    }
  }

  return Object.fromEntries(Object.entries(canonicalOutputs).map(([output, target]) => {
    const targets = [...new Set([target, ...outputTargets(outputs[output])])]
    return [output, targets.length === 1 ? targets[0]! : targets]
  }).concat(Object.entries(outputs).filter(([output]) => !(output in canonicalOutputs))))
}

function outputTargets(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value]
}

function normalizeRecipeSteps(steps: readonly WorkspaceRecipeStep[], label: string): WorkspaceRecipeStep[] {
  return steps.map((step, index) => {
    if (!step.command || typeof step.command !== "string") {
      throw new Error(`${label}[${index}] requires command`)
    }

    return {
      command: step.command,
      ...(step.args !== undefined ? { args: step.args } : {}),
      ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      ...(step.metadata !== undefined ? { metadata: step.metadata } : {}),
      ...(step.allowFailure !== undefined ? { allowFailure: step.allowFailure } : {}),
      ...(step.advisory !== undefined ? { advisory: step.advisory } : {}),
    }
  })
}

export function buildWordPressBenchRecipe(options: WordPressBenchRecipeOptions): WorkspaceRecipe {
  const pluginSlug = requiredPluginSlug(options.pluginSlug, "buildWordPressBenchRecipe")
  const componentId = options.componentId?.trim() || pluginSlug
  const mounts = normalizeRecipeMounts(options.mounts, { defaultMode: "readonly" })
  const hasCustomDatabaseDropIn = mounts.some((mount) => mount.type === "file"
    && mount.phase === "pre-install"
    && mount.target === "/wordpress/wp-content/db.php")

  return {
    schema: "wp-codebox/workspace-recipe/v1",
    runtime: {
      wp: options.wordpressVersion ?? DEFAULT_WORDPRESS_VERSION,
      ...(hasCustomDatabaseDropIn ? { databaseSetup: "custom-drop-in" as const } : {}),
      blueprint: blueprintWithWpConfigDefines(options.blueprint ?? {}, options.wpConfigDefines ?? {}),
    },
    inputs: {
      extra_plugins: normalizeExtraPlugins(options.extra_plugins),
      mounts,
    },
    workflow: {
      ...(options.prepareSteps && options.prepareSteps.length > 0 ? { before: normalizeRecipeSteps(options.prepareSteps, "prepareSteps") } : {}),
      steps: [{
        command: "wordpress.bench",
        args: [
          commandArg("component-id", componentId),
          commandArg("plugin-slug", pluginSlug),
          commandArg("iterations", positiveInteger(options.iterations, 3)),
          commandArg("warmup", nonNegativeInteger(options.warmupIterations, 1)),
          commandStringListArg("dependency-slugs", options.dependencySlugs ?? []),
          commandJsonArg("env-json", options.env ?? {}),
          commandJsonArg("bootstrap-files-json", options.bootstrapFiles ?? []),
          commandJsonArg("workloads-json", options.workloads ?? []),
          commandJsonArg("scenario-ids-json", normalizeScenarioIds(options.scenarioIds ?? [])),
          commandJsonArg("lifecycle-json", options.lifecycle ?? {}),
          commandJsonArg("reset-policy-json", options.resetPolicy ?? {}),
        ],
      }, ...normalizeRecipeSteps(options.postSteps ?? [], "postSteps")],
    },
  }
}

function normalizeExtraPlugins(plugins: readonly WorkspaceRecipeExtraPlugin[] = []): WorkspaceRecipeExtraPlugin[] {
  return plugins.map((plugin, index) => {
    if (!plugin.source || typeof plugin.source !== "string") {
      throw new Error(`Recipe extra plugin ${index} requires source`)
    }

    const normalized: WorkspaceRecipeExtraPlugin = {
      source: plugin.source,
    }
    if (plugin.slug !== undefined) {
      normalized.slug = plugin.slug
    }
    if (plugin.sourceRoot !== undefined) {
      normalized.sourceRoot = plugin.sourceRoot
    }
    if (plugin.sourceSubpath !== undefined) {
      normalized.sourceSubpath = plugin.sourceSubpath
    }
    if (plugin.originalSource !== undefined) {
      normalized.originalSource = plugin.originalSource
    }
    if (plugin.pluginFile !== undefined) {
      normalized.pluginFile = plugin.pluginFile
    }
    if (plugin.activate !== undefined) {
      normalized.activate = plugin.activate
    }
    if (plugin.sha256 !== undefined) {
      normalized.sha256 = plugin.sha256
    }
    if (plugin.loadAs !== undefined) {
      normalized.loadAs = plugin.loadAs
    }
    if (plugin.composer !== undefined) {
      normalized.composer = plugin.composer
    }
    if (plugin.metadata !== undefined) {
      normalized.metadata = plugin.metadata
    }

    return normalized
  })
}

function normalizeExtraThemes(themes: readonly WorkspaceRecipeExtraTheme[] = []): WorkspaceRecipeExtraTheme[] {
  const normalized = themes.map((theme, index) => {
    if (!theme || typeof theme !== "object") {
      throw new Error(`Recipe extra theme ${index} must be an object`)
    }
    if ((typeof theme.source !== "string" || !theme.source) && (typeof theme.sourcePath !== "string" || !theme.sourcePath)) {
      throw new Error(`Recipe extra theme ${index} requires source`)
    }
    const entry: WorkspaceRecipeExtraTheme = {}
    for (const key of ["source", "sourcePath", "sourceRoot", "sourceSubpath", "sourceSubdir", "originalSource", "slug", "mountSlug", "activate", "sha256", "metadata"] as const) {
      if (theme[key] !== undefined) {
        (entry as Record<string, unknown>)[key] = theme[key]
      }
    }
    return entry
  })
  phpunitDependencyThemes(normalized)
  return normalized
}

function blueprintWithWpConfigDefines(blueprint: unknown, defines: JsonObject): unknown {
  const defineKeys = Object.keys(defines)
  if (defineKeys.length === 0) {
    return blueprint
  }

  if (!isPlainObject(blueprint)) {
    return { steps: [{ step: "defineWpConfigConsts", consts: defines }] }
  }

  const existingSteps = Array.isArray(blueprint.steps) ? blueprint.steps : []
  return {
    ...blueprint,
    steps: [...existingSteps, { step: "defineWpConfigConsts", consts: defines }],
  }
}


/**
 * Repair `site_admins` after Playground's `enableMultisite` step.
 *
 * The network install leaves `site_admins` as an empty string rather than the
 * `array( $admin_login )` core's populate_network() normally writes —
 * `admin_user_id` and `admin_email` come out correct, so the install only
 * partially succeeds. An empty value is worse than a missing one: core falls
 * back to a sane default only when the option is absent
 * (`get_site_option( 'site_admins', array( 'admin' ) )`), so the empty string
 * is returned instead and reaches `in_array()`:
 *
 *   TypeError: in_array(): Argument #2 ($haystack) must be of type array,
 *   string given (wp-includes/capabilities.php)
 *
 * That fatals `is_super_admin()`, `grant_super_admin()` and every
 * `manage_network_*` capability check, so any multisite suite touching network
 * capabilities dies inside core rather than failing usefully.
 *
 * Idempotent and conservative: only writes when the current value is not a
 * non-empty array, and derives the login from `admin_user_id` rather than
 * assuming "admin".
 */
function multisiteSiteAdminsRepairPhp(): string {
  return `
$admins = get_site_option('site_admins');
if (!is_array($admins) || $admins === array()) {
    $login = null;
    $admin_user_id = (int) get_site_option('admin_user_id');
    if ($admin_user_id > 0) {
        $user = get_userdata($admin_user_id);
        if ($user && $user->user_login !== '') { $login = $user->user_login; }
    }
    if ($login === null) {
        $first = get_users(array('number' => 1, 'orderby' => 'ID', 'order' => 'ASC', 'fields' => array('user_login')));
        if (!empty($first)) { $login = $first[0]->user_login; }
    }
    if ($login !== null) { update_site_option('site_admins', array($login)); }
}`
}

function blueprintWithMultisite(blueprint: unknown, multisite: boolean): unknown {
  if (!multisite) {
    return blueprint
  }

  const multisiteSteps = [{ step: "enableMultisite" }, { step: "runPHP", code: multisiteSiteAdminsRepairPhp() }]

  if (!isPlainObject(blueprint)) {
    return { steps: multisiteSteps }
  }

  const existingSteps = Array.isArray(blueprint.steps) ? blueprint.steps : []
  if (existingSteps.some((step) => isPlainObject(step) && step.step === "enableMultisite")) {
    return blueprint
  }
  return {
    ...blueprint,
    steps: [...multisiteSteps, ...existingSteps],
  }
}

function multisitePreview(preview: RuntimePreviewSpec | undefined, multisite: boolean): RuntimePreviewSpec {
  if (!multisite || preview?.siteUrl) {
    return preview ?? {}
  }
  return {
    ...preview,
    siteUrl: "http://localhost",
  }
}

function requiredPluginSlug(value: string, caller: string): string {
  const slug = value.trim()
  if (!slug) {
    throw new Error(`${caller} requires pluginSlug`)
  }
  return slug
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function normalizeScenarioIds(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
