import { cp, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, posix, resolve } from "node:path"
import { booleanCommandArg, phpRuntimeRecipePluginPreloadFunction, type ExecutionResult, type MountSpec, type Runtime, type RuntimeCreateSpec, type WorkspaceRecipe, type WorkspaceRecipeExtraPlugin, type WorkspaceRecipeMount, type WorkspaceRecipePluginRuntimeHealthProbe } from "@automattic/wp-codebox-core"
import { requiresManagedMultisitePreinstall } from "@automattic/wp-codebox-playground"
import { installMuPluginsCode, installPluginComposerAutoloadersCode, prepareExtraPlugins, prepareRecipeDependencyOverlays, prepareRecipeExtraPlugins, prepareRecipeExtraThemes, prepareRecipeRuntimeOverlays, prepareRecipeStagedFiles, prepareRecipeWorkspacePreloads, prepareRecipeWorkspaces, recipeMountType, type PreparedDependencyOverlay, type PreparedExtraPlugin, type PreparedExtraTheme, type PreparedRuntimeOverlay, type PreparedStagedFile, type PreparedWorkspaceMount } from "../recipe-sources.js"
import { pluginRuntimeHealthProbeStep, type RecipeWorkflowPhase } from "../recipe-validation.js"
import { pluginRuntimeHealthProbeStepIndex, pluginRuntimeSetupStepIndex } from "../recipe-dry-run.js"
import { prepareRecipeRuntimeBackendPackage, type PreparedRuntimeBackendPackage } from "../recipe-backend-package.js"
import { recipeExecutionSpec } from "../agent-sandbox.js"
import { recipeInputMountPathMap, type InputMountPathMapping } from "../input-mount-paths.js"
import type { RecipeRunPhaseExecutor } from "./recipe-run-phase-executor.js"
import type { RecipeExecutionResult, RecipeInterruptionController, RecipePhaseEvidence, RecipePhaseName } from "./recipe-run-types.js"

export { assertResolvedInputMountPathArgs, recipeInputMountPathMap, rewriteInputMountPath, rewriteInputMountPathArgs, type InputMountPathMapping } from "../input-mount-paths.js"

export interface PreparedRecipeRuntimeSetup {
  workspaceMounts: PreparedWorkspaceMount[]
  extraPlugins: PreparedExtraPlugin[]
  extraThemes?: PreparedExtraTheme[]
  dependencyOverlays: PreparedDependencyOverlay[]
  stagedFiles: PreparedStagedFile[]
  overlays: PreparedRuntimeOverlay[]
  inputMountBaselinePaths: string[]
  inputMountPathMap: InputMountPathMapping[]
  backendPackage?: PreparedRuntimeBackendPackage
}

export interface RecipeRuntimeSetupResult {
  executions: RecipeExecutionResult[]
}

export async function preparePhasedRecipePlugins(plugins: WorkspaceRecipeExtraPlugin[], recipeDirectory: string, options: { allowWordPressOrgDownloads?: boolean } = {}): Promise<PreparedExtraPlugin[]> {
  return prepareExtraPlugins(plugins, recipeDirectory, options)
}

export async function applyPhasedRecipePlugins(args: {
  plugins: PreparedExtraPlugin[]
  runtime: Runtime
  phaseExecutor: RecipeRunPhaseExecutor
  interruption?: RecipeInterruptionController
  recipePhase: RecipeWorkflowPhase
  recipeStepIndex: number
}): Promise<RecipeExecutionResult[]> {
  const { plugins, runtime, phaseExecutor, interruption, recipePhase, recipeStepIndex } = args
  const executions: RecipeExecutionResult[] = []
  const mounts = preparedExtraPluginMounts(plugins)
  await mountPreparedExtraPlugins(runtime, plugins, mounts, phaseExecutor, interruption, "mount_phased_plugins")
  if (mounts.length > 0) {
    await phaseExecutor.operation("phased-plugin.materialize", () => materializePreparedMounts(runtime, mounts))
    interruption?.throwIfInterrupted()
  }
  const activatedPlugins = plugins.filter((plugin) => plugin.loadAs === "plugin" && plugin.activate !== false)
  executions.push(...await installPreparedExtraPluginRuntime({
    runtime,
    plugins,
    activatedPlugins,
    phaseExecutor,
    interruption,
    recipePhase,
    loaderStepIndex: recipeStepIndex,
    activationStepIndex: recipeStepIndex,
    activationPhase: "activate_phased_plugins",
  }))
  if (activatedPlugins.length > 0) {
    await phaseExecutor.tracker.run("phased_plugin_readiness", { count: activatedPlugins.length, plugins: activatedPlugins.map((plugin) => ({ slug: plugin.slug, pluginFile: plugin.pluginFile })) }, async () => {
      for (const plugin of activatedPlugins) {
        const probe = pluginRuntimeHealthProbeStep({ name: `phased-plugin-active:${plugin.pluginFile}`, type: "plugin-active", pluginFile: plugin.pluginFile })
        executions.push(withRecipeExecutionPhase(await runtime.execute({ command: probe.command, args: probe.args ?? [] }), recipePhase, recipeStepIndex, `phased-plugin.readiness:${plugin.pluginFile}`))
        interruption?.throwIfInterrupted()
      }
    })
  }
  return executions
}

export async function prepareRecipeRuntimeSetup(recipe: WorkspaceRecipe, recipeDirectory: string, runtimeBackend: string): Promise<PreparedRecipeRuntimeSetup> {
  const extraPlugins = await prepareRecipeExtraPlugins(recipe, recipeDirectory)
  const extraThemes = await prepareRecipeExtraThemes(recipe, recipeDirectory)
  const workspaceMounts = [
    ...await prepareRecipeWorkspaces(recipe, recipeDirectory),
    ...await prepareRecipeWorkspacePreloads(recipe),
  ]
  return {
    workspaceMounts,
    extraPlugins,
    extraThemes,
    dependencyOverlays: await prepareRecipeDependencyOverlays(recipe, recipeDirectory, extraPlugins),
    stagedFiles: await prepareRecipeStagedFiles(recipe, recipeDirectory),
    overlays: await prepareRecipeRuntimeOverlaysForRun(recipe, recipeDirectory),
    inputMountBaselinePaths: [],
    inputMountPathMap: recipeInputMountPathMap(recipe),
    backendPackage: await prepareRecipeRuntimeBackendPackage(recipe, recipeDirectory, runtimeBackend),
  }
}

export async function applyRecipeRuntimeSetup(args: {
  recipe: WorkspaceRecipe
  recipeDirectory: string
  runtime: Runtime
  prepared: PreparedRecipeRuntimeSetup
  phaseExecutor: RecipeRunPhaseExecutor
  runtimeSpec: Pick<RuntimeCreateSpec, "environment" | "runtimeEnv">
  interruption?: RecipeInterruptionController
}): Promise<RecipeRuntimeSetupResult> {
  const { recipe, recipeDirectory, runtime, runtimeSpec, prepared, phaseExecutor, interruption } = args
  const { workspaceMounts, extraPlugins, extraThemes = [], dependencyOverlays, stagedFiles, overlays, inputMountBaselinePaths, inputMountPathMap } = prepared
  const executions: RecipeExecutionResult[] = []
  const phaseTracker = phaseExecutor.tracker
  const awaitRecipe = <T>(operation: string, promiseOrFactory: Promise<T> | (() => Promise<T>), timeoutMs?: number): Promise<T> => phaseExecutor.operation(operation, promiseOrFactory, timeoutMs)
  const overlayCopies: Array<{ source: string; target: string }> = []

  for (const [index, mount] of (recipe.runtime?.stack?.mounts ?? []).entries()) {
    const source = resolve(recipeDirectory, mount.source)
    await awaitRecipe(`runtime.stack.mount[${index}]`, runtime.mount({
      type: await recipeMountType(source, mount.type),
      source,
      target: mount.target,
      mode: mount.mode ?? "readonly",
      ...(mount.captureArtifacts !== undefined ? { captureArtifacts: mount.captureArtifacts } : {}),
      metadata: {
        kind: "runtime-stack-mount",
        index,
        ...(mount.metadata ?? {}),
      },
    }))
    interruption?.throwIfInterrupted()
  }

  for (const [index, mount] of (recipe.distribution?.sourceMounts ?? []).entries()) {
    const source = resolve(recipeDirectory, mount.source)
    await awaitRecipe(`distribution.source-mount[${index}]:${mount.target}`, runtime.mount({
      type: await recipeMountType(source, mount.type),
      source,
      target: mount.target,
      mode: mount.mode ?? "readonly",
      ...(mount.captureArtifacts !== undefined ? { captureArtifacts: mount.captureArtifacts } : {}),
      metadata: {
        kind: "distribution-source-mount",
        index,
        ...(mount.role ? { role: mount.role } : {}),
        ...(mount.ref ? { ref: mount.ref } : {}),
        ...(mount.metadata ?? {}),
      },
    }))
    interruption?.throwIfInterrupted()
  }

  if (recipe.distribution) {
    phaseTracker.complete("apply_distribution", distributionRuntimeData(recipe))
  }

  for (const [index, overlay] of overlays.entries()) {
    const mountedTarget = runtimeOverlayMountTarget(overlay, index)
    await awaitRecipe(`runtime.overlay.mount:${overlay.target}`, runtime.mount({
      type: overlay.type,
      source: overlay.source,
      target: mountedTarget,
      mode: overlay.mode,
      metadata: overlay.metadata,
    }))
    if (mountedTarget !== overlay.target) {
      overlayCopies.push({ source: mountedTarget, target: overlay.target })
    }
    interruption?.throwIfInterrupted()
  }

  for (const workspace of workspaceMounts) {
    await awaitRecipe(`workspace.mount:${workspace.target}`, runtime.mount({
      type: "directory",
      source: workspace.source,
      target: workspace.target,
      mode: workspace.mode,
      metadata: workspace.metadata,
    }))
    interruption?.throwIfInterrupted()
  }

  const extraPluginMounts = preparedExtraPluginMounts(extraPlugins)
  await mountPreparedExtraPlugins(runtime, extraPlugins, extraPluginMounts, phaseExecutor, interruption, "mount_plugins")

  const extraThemeMounts = preparedExtraThemeMounts(extraThemes)
  await mountPreparedExtraThemes(runtime, extraThemes, extraThemeMounts, phaseExecutor, interruption, "mount_themes")

  await phaseTracker.run("materialize_runtime_inputs", phaseRuntimeInputData(recipe, extraPlugins, stagedFiles, dependencyOverlays), async () => {
    for (const overlay of overlayCopies) {
      executions.push(withRecipeExecutionPhase(await runtime.execute({ command: "wordpress.run-php", args: setupPhpArgs(copyRuntimeOverlayCode(overlay.source, overlay.target)) }), "setup", -3, `runtime.overlay.copy:${overlay.target}`))
      interruption?.throwIfInterrupted()
    }

    for (const overlay of dependencyOverlays) {
      await awaitRecipe(`dependency-overlay.mount:${overlay.package}`, runtime.mount({
        type: overlay.type,
        source: overlay.source,
        target: overlay.target,
        mode: overlay.mode,
        metadata: overlay.metadata,
      }))
      interruption?.throwIfInterrupted()
    }

    const inputMounts: MountSpec[] = []
    for (const [index, mount] of (recipe.inputs?.mounts ?? []).entries()) {
      const source = resolve(recipeDirectory, mount.source)
      const target = inputMountPathMap[index]?.canonicalTarget ?? mount.target
      const metadata = await inputMountMetadataWithBaseline(source, mount, inputMountBaselinePaths, target)
      const inputMount: MountSpec = {
        type: await recipeMountType(source, mount.type),
        source,
        target,
        mode: mount.mode ?? "readwrite",
        ...(mount.captureArtifacts !== undefined ? { captureArtifacts: mount.captureArtifacts } : {}),
        ...(mount.phase !== undefined ? { phase: mount.phase } : {}),
        metadata,
      }
      inputMounts.push(inputMount)
      await awaitRecipe(`input.mount:${mount.target}`, runtime.mount(inputMount))
      interruption?.throwIfInterrupted()
    }

    for (const stagedFile of stagedFiles) {
      await awaitRecipe(`staged-file.mount:${stagedFile.target}`, runtime.mount({
        type: stagedFile.type,
        source: stagedFile.source,
        target: stagedFile.target,
        mode: "readwrite",
        metadata: stagedFile.metadata,
      }))
      interruption?.throwIfInterrupted()
    }

    const materializableMounts: MountSpec[] = [
      ...extraPluginMounts,
      ...extraThemeMounts,
      ...inputMounts,
      ...stagedFiles.map((stagedFile) => ({
        type: stagedFile.type,
        source: stagedFile.source,
        target: stagedFile.target,
        mode: "readwrite" as const,
        metadata: stagedFile.metadata,
      })),
    ]
    if (materializableMounts.length > 0 && canMaterializeMounts(runtime)) {
      await awaitRecipe("input.materialize", () => materializePreparedMounts(runtime, materializableMounts))
      interruption?.throwIfInterrupted()
    }
  })

  if (recipeHasPhpunitDiscoveryOnly(recipe)) {
    return { executions }
  }

  const isolateManagedMultisitePreinstall = recipeHasManagedMultisitePhpunit(recipe, runtimeSpec)
  const deferredPluginFiles = managedPhpunitDeferredPluginFiles(recipe, runtimeSpec)
  const activatedPlugins = extraPlugins.filter((plugin) => plugin.loadAs === "plugin" && plugin.activate !== false && !deferredPluginFiles.has(plugin.pluginFile))
  executions.push(...await installPreparedExtraPluginRuntime({
    runtime,
    plugins: isolateManagedMultisitePreinstall ? [] : extraPlugins,
    activatedPlugins,
    phaseExecutor,
    interruption,
    recipePhase: "setup",
    loaderStepIndex: -2,
    activationStepIndex: -1,
    activationPhase: "activate_plugins",
  }))

  executions.push(...await installPreparedExtraThemeRuntime({
    runtime,
    themes: extraThemes,
    phaseExecutor,
    interruption,
    recipePhase: "setup",
    activationStepIndex: -1,
    activationPhase: "activate_theme",
  }))

  for (const [index, setupStep] of (recipe.inputs?.pluginRuntime?.setup ?? []).entries()) {
    executions.push(await awaitRecipe(`plugin-runtime.setup[${index}]`, executeRecipePluginRuntimeStep(runtime, setupStep, recipeDirectory, "setup", index, inputMountPathMap)))
    interruption?.throwIfInterrupted()
  }

  for (const [index, probe] of (recipe.inputs?.pluginRuntime?.healthProbes ?? []).entries()) {
    executions.push(await awaitRecipe(`plugin-runtime.health:${probe.name}`, executeRecipePluginRuntimeHealthProbe(runtime, probe, recipeDirectory, index, inputMountPathMap)))
    interruption?.throwIfInterrupted()
  }

  return { executions }
}

function managedPhpunitDeferredPluginFiles(recipe: WorkspaceRecipe, runtimeSpec: Pick<RuntimeCreateSpec, "environment" | "runtimeEnv">): Set<string> {
  const deferred = new Set<string>()
  for (const step of [...(recipe.workflow.before ?? []), ...recipe.workflow.steps, ...(recipe.workflow.after ?? [])]) {
    if (step.command !== "wordpress.phpunit" || !requiresManagedMultisitePreinstall(step.args ?? [], runtimeSpec)) continue
    const raw = (step.args ?? []).find((arg) => arg.startsWith("dependency-plugins-json="))?.slice("dependency-plugins-json=".length)
    if (!raw) continue
    const plugins = JSON.parse(raw) as unknown
    if (!Array.isArray(plugins)) throw new Error("dependency-plugins-json must be a JSON array")
    for (const plugin of plugins) {
      if (plugin && typeof plugin === "object" && !Array.isArray(plugin) && typeof (plugin as { pluginFile?: unknown }).pluginFile === "string") {
        deferred.add((plugin as { pluginFile: string }).pluginFile)
      }
    }
  }
  return deferred
}

function recipeHasManagedMultisitePhpunit(recipe: WorkspaceRecipe, runtimeSpec: Pick<RuntimeCreateSpec, "environment" | "runtimeEnv">): boolean {
  return [...(recipe.workflow.before ?? []), ...recipe.workflow.steps, ...(recipe.workflow.after ?? [])]
    .some((step) => step.command === "wordpress.phpunit" && requiresManagedMultisitePreinstall(step.args ?? [], runtimeSpec))
}

export function recipeHasPhpunitDiscoveryOnly(recipe: WorkspaceRecipe): boolean {
  const steps = [...(recipe.workflow.before ?? []), ...recipe.workflow.steps, ...(recipe.workflow.after ?? [])]
  const discoverySteps = steps.filter((step) => step.command === "wordpress.phpunit" && booleanCommandArg(step.args ?? [], "discovery-only"))
  if (discoverySteps.length === 0) return false
  if (steps.length !== 1 || discoverySteps.length !== 1) {
    throw new Error("wordpress.phpunit discovery-only must be the recipe's sole workflow step")
  }
  return true
}

export async function cleanupInputMountBaselines(paths: string[]): Promise<void> {
  await Promise.all(paths.map((path) => rm(path, { recursive: true, force: true })))
  paths.length = 0
}

export function recipeRunDependencyOverlay(overlay: PreparedDependencyOverlay): Record<string, unknown> {
  return {
    source: overlay.source,
    sourceRef: overlay.sourceRef,
    ...(overlay.reference ? { reference: overlay.reference } : {}),
    target: overlay.target,
    package: overlay.package,
    consumer: overlay.consumer,
    type: overlay.type,
    mode: overlay.mode,
    metadata: overlay.metadata,
  }
}

export function recipeRunStagedFile(stagedFile: PreparedStagedFile) {
  const index = typeof stagedFile.metadata.index === "number" ? stagedFile.metadata.index : 0
  return {
    index,
    source: stagedFile.originalSource,
    sourceRef: stagedFile.sourceRef,
    target: stagedFile.target,
    type: stagedFile.type,
    provenance: stagedFile.provenance,
    action: "staged" as const,
  }
}

export function recipeRunExtraPlugin(plugin: PreparedExtraPlugin): Record<string, unknown> {
  return {
    source: plugin.source,
    slug: plugin.slug,
    target: plugin.target,
    pluginFile: plugin.pluginFile,
    activate: plugin.activate,
    loadAs: plugin.loadAs,
    provenance: plugin.provenance,
    metadata: plugin.metadata,
  }
}

function normalizeSandboxPath(path: string): string {
  const normalized = posix.normalize(path.trim().replace(/\\+/g, "/"))
  return normalized === "/" ? normalized : normalized.replace(/\/+$/g, "")
}

async function prepareRecipeRuntimeOverlaysForRun(recipe: WorkspaceRecipe, recipeDirectory: string): Promise<PreparedRuntimeOverlay[]> {
  try {
    return await prepareRecipeRuntimeOverlays(recipe, recipeDirectory)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Recipe runtime overlay preparation failed: ${message}`, { cause: error })
  }
}

function withRecipeExecutionPhase(execution: ExecutionResult, recipePhase: RecipeWorkflowPhase, recipeStepIndex: number, recipeCommand?: string): RecipeExecutionResult {
  return {
    ...execution,
    recipePhase,
    recipeStepIndex,
    recipeCommand,
  }
}

async function executeRecipePluginRuntimeStep(runtime: Runtime, step: WorkspaceRecipe["workflow"]["steps"][number], recipeDirectory: string, phase: "setup", index: number, inputMountPathMap: readonly InputMountPathMapping[] = []): Promise<RecipeExecutionResult> {
  try {
    const execution = await runtime.execute(await recipeExecutionSpec(step, recipeDirectory, undefined, { inputMountPathMap }))
    return withRecipeExecutionPhase(execution, phase, pluginRuntimeSetupStepIndex(index), `plugin-runtime.setup:${index}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Recipe plugin runtime setup[${index}] failed: ${message}`, { cause: error })
  }
}

async function executeRecipePluginRuntimeHealthProbe(runtime: Runtime, probe: WorkspaceRecipePluginRuntimeHealthProbe, recipeDirectory: string, index: number, inputMountPathMap: readonly InputMountPathMapping[] = []): Promise<RecipeExecutionResult> {
  try {
    const execution = await runtime.execute(await recipeExecutionSpec(pluginRuntimeHealthProbeStep(probe), recipeDirectory, undefined, { inputMountPathMap }))
    return withRecipeExecutionPhase(execution, "setup", pluginRuntimeHealthProbeStepIndex(index), `plugin-runtime.health:${probe.name}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Recipe plugin runtime health probe "${probe.name}" failed: ${message}`, { cause: error })
  }
}

async function activePlugins(runtime: Runtime): Promise<string[]> {
  const execution = await runtime.execute({
    command: "wordpress.run-php",
    args: setupPhpArgs("echo wp_json_encode(array_values((array) get_option('active_plugins', array())));"),
  })
  const parsed = JSON.parse(execution.stdout.trim() || "[]") as unknown
  return Array.isArray(parsed) ? parsed.filter((plugin): plugin is string => typeof plugin === "string") : []
}

function setupPhpArgs(code: string): string[] {
  return ["recipe-active-plugins=none", `code=${code}`]
}

function runtimeOverlayMountTarget(overlay: PreparedRuntimeOverlay, index: number): string {
  const metadata = overlay.metadata ?? {}
  if (metadata.library === "php-ai-client" && overlay.target === "/wordpress/wp-includes/php-ai-client") {
    return `/tmp/wp-codebox-runtime-overlays/${index}/php-ai-client`
  }
  return overlay.target
}

function copyRuntimeOverlayCode(source: string, target: string): string {
  return `$source = ${JSON.stringify(source)};
$target = ${JSON.stringify(target)};
if (!is_dir($source)) {
    throw new RuntimeException('Runtime overlay source is not mounted: ' . $source);
}
if (!is_dir($target) && !wp_mkdir_p($target)) {
    throw new RuntimeException('Runtime overlay target could not be created: ' . $target);
}
$iterator = new RecursiveIteratorIterator(
    new RecursiveDirectoryIterator($source, FilesystemIterator::SKIP_DOTS),
    RecursiveIteratorIterator::SELF_FIRST
);
foreach ($iterator as $item) {
    $relative = substr($item->getPathname(), strlen($source) + 1);
    $destination = $target . '/' . $relative;
    if ($item->isDir()) {
        if (!is_dir($destination) && !wp_mkdir_p($destination)) {
            throw new RuntimeException('Runtime overlay directory could not be created: ' . $destination);
        }
        continue;
    }
    $parent = dirname($destination);
    if (!is_dir($parent) && !wp_mkdir_p($parent)) {
        throw new RuntimeException('Runtime overlay parent directory could not be created: ' . $parent);
    }
    if (!copy($item->getPathname(), $destination)) {
        throw new RuntimeException('Runtime overlay file could not be copied: ' . $destination);
    }
}
echo wp_json_encode(array('source' => $source, 'target' => $target, 'copied' => true));`;
}

function preparedExtraPluginMounts(plugins: PreparedExtraPlugin[]): MountSpec[] {
  return plugins.map((plugin) => ({
    type: "directory",
    source: plugin.source,
    ...(plugin.sourceRoot !== undefined ? { sourceRoot: plugin.sourceRoot } : {}),
    ...(plugin.disposableExtraction ? { sourceOwnership: "run-disposable" as const } : {}),
    target: plugin.target,
    mode: "readonly",
    ...(plugin.metadata?.phase === "pre-install" ? { phase: "pre-install" as const } : {}),
    metadata: {
      kind: "extra-plugin",
      slug: plugin.slug,
      source: plugin.provenance,
    },
  }))
}

async function mountPreparedExtraPlugins(runtime: Runtime, plugins: PreparedExtraPlugin[], mounts: MountSpec[], phaseExecutor: RecipeRunPhaseExecutor, interruption: RecipeInterruptionController | undefined, phaseName: RecipePhaseName): Promise<void> {
  await phaseExecutor.tracker.run(phaseName, phasePluginMountData(plugins), async () => {
    for (const [index, plugin] of plugins.entries()) {
      await phaseExecutor.operation(`extra-plugin.mount:${plugin.slug}`, runtime.mount(mounts[index]))
      if (plugin.metadata?.databaseDropIn === true) {
        await phaseExecutor.operation(`extra-plugin.drop-in:${plugin.slug}`, runtime.mount({
          type: "file",
          source: join(plugin.source, "db.php"),
          ...(plugin.sourceRoot !== undefined ? { sourceRoot: plugin.sourceRoot } : {}),
          target: "/wordpress/wp-content/db.php",
          mode: "readonly",
          phase: "pre-install",
          metadata: { kind: "extra-plugin-database-drop-in", slug: plugin.slug, source: plugin.provenance },
        }))
      }
      interruption?.throwIfInterrupted()
    }
  })
}

function preparedExtraThemeMounts(themes: PreparedExtraTheme[]): MountSpec[] {
  return themes.map((theme) => ({
    type: "directory",
    source: theme.source,
    target: theme.target,
    mode: "readonly",
    metadata: {
      kind: "extra-theme",
      slug: theme.slug,
      source: theme.provenance,
    },
  }))
}

async function mountPreparedExtraThemes(runtime: Runtime, themes: PreparedExtraTheme[], mounts: MountSpec[], phaseExecutor: RecipeRunPhaseExecutor, interruption: RecipeInterruptionController | undefined, phaseName: RecipePhaseName): Promise<void> {
  await phaseExecutor.tracker.run(phaseName, phaseThemeMountData(themes), async () => {
    for (const [index, theme] of themes.entries()) {
      await phaseExecutor.operation(`extra-theme.mount:${theme.slug}`, runtime.mount(mounts[index]))
      interruption?.throwIfInterrupted()
    }
  })
}

function phaseThemeMountData(themes: PreparedExtraTheme[]): Record<string, unknown> {
  return {
    count: themes.length,
    themes: themes.map((theme) => ({ slug: theme.slug, target: theme.target, activate: theme.activate })),
  }
}

function canMaterializeMounts(runtime: Runtime): boolean {
  return typeof runtime.materializeStagedInputs === "function" || typeof runtime.materializeMounts === "function"
}

async function materializePreparedMounts(runtime: Runtime, mounts: MountSpec[]): Promise<unknown> {
  if (runtime.materializeStagedInputs) return runtime.materializeStagedInputs(mounts)
  if (runtime.materializeMounts) return runtime.materializeMounts(mounts)
  return undefined
}

async function installPreparedExtraPluginRuntime(args: {
  runtime: Runtime
  plugins: PreparedExtraPlugin[]
  activatedPlugins: PreparedExtraPlugin[]
  phaseExecutor: RecipeRunPhaseExecutor
  interruption?: RecipeInterruptionController
  recipePhase: RecipeWorkflowPhase
  loaderStepIndex: number
  activationStepIndex: number
  activationPhase: RecipePhaseName
}): Promise<RecipeExecutionResult[]> {
  const { runtime, plugins, activatedPlugins, phaseExecutor, interruption, recipePhase, loaderStepIndex, activationStepIndex, activationPhase } = args
  const executions: RecipeExecutionResult[] = []
  const muPluginInstallCode = installMuPluginsCode(plugins)
  if (muPluginInstallCode) {
    executions.push(withRecipeExecutionPhase(await runtime.execute({ command: "wordpress.run-php", args: setupPhpArgs(muPluginInstallCode) }), recipePhase, loaderStepIndex, "extra-plugin.install-mu-loader"))
  }
  const composerAutoloaderInstallCode = installPluginComposerAutoloadersCode(plugins)
  if (composerAutoloaderInstallCode) {
    executions.push(withRecipeExecutionPhase(await runtime.execute({ command: "wordpress.run-php", args: setupPhpArgs(composerAutoloaderInstallCode) }), recipePhase, loaderStepIndex, "extra-plugin.install-composer-autoloaders"))
  }
  if (activatedPlugins.length === 0) return executions

  const activePluginsAfterActivation = await phaseExecutor.tracker.run(activationPhase, phasePluginActivationData(activatedPlugins), async () => {
    for (const plugin of activatedPlugins) {
      executions.push(withRecipeExecutionPhase(await runtime.execute({ command: "wordpress.run-php", args: setupPhpArgs(activateExtraPluginCode(plugin)) }), recipePhase, activationStepIndex, `extra-plugin.activate:${plugin.pluginFile}`))
      interruption?.throwIfInterrupted()
    }
    return activePlugins(runtime)
  })
  const activationEvidence = [...phaseExecutor.tracker.list()].reverse().find((phase: RecipePhaseEvidence) => phase.name === activationPhase)
  if (activationEvidence?.data) activationEvidence.data.activePlugins = activePluginsAfterActivation
  return executions
}

function phasePluginMountData(extraPlugins: PreparedExtraPlugin[]): Record<string, unknown> {
  return {
    count: extraPlugins.length,
    plugins: extraPlugins.map((plugin) => ({ slug: plugin.slug, pluginFile: plugin.pluginFile, target: plugin.target, loadAs: plugin.loadAs })),
  }
}

/**
 * Themes have no mu-plugin loader, no Composer autoload, and no phased/
 * artifact-based install path -- those are plugin-specific component-
 * contract concerns (component-contracts.ts resolvePluginEntrypointContract)
 * that do not apply to a theme's style.css contract. At most one extra_themes
 * entry may declare activate:true (enforced in prepareExtraThemes), so this
 * mounts every prepared theme and activates that single theme via
 * switch_theme, not activate_plugin.
 */
async function installPreparedExtraThemeRuntime(args: {
  runtime: Runtime
  themes: PreparedExtraTheme[]
  phaseExecutor: RecipeRunPhaseExecutor
  interruption?: RecipeInterruptionController
  recipePhase: RecipeWorkflowPhase
  activationStepIndex: number
  activationPhase: RecipePhaseName
}): Promise<RecipeExecutionResult[]> {
  const { runtime, themes, phaseExecutor, interruption, recipePhase, activationStepIndex, activationPhase } = args
  const executions: RecipeExecutionResult[] = []
  const activeTheme = themes.find((theme) => theme.activate)
  if (!activeTheme) return executions

  await phaseExecutor.tracker.run(activationPhase, phaseThemeActivationData(activeTheme), async () => {
    executions.push(withRecipeExecutionPhase(await runtime.execute({ command: "wordpress.run-php", args: setupPhpArgs(activateExtraThemeCode(activeTheme)) }), recipePhase, activationStepIndex, `extra-theme.activate:${activeTheme.slug}`))
    interruption?.throwIfInterrupted()
  })
  return executions
}

function phaseThemeActivationData(theme: PreparedExtraTheme): Record<string, unknown> {
  return { slug: theme.slug, target: theme.target, themeName: theme.themeName }
}

function phaseRuntimeInputData(recipe: WorkspaceRecipe, extraPlugins: PreparedExtraPlugin[], stagedFiles: PreparedStagedFile[], dependencyOverlays: PreparedDependencyOverlay[]): Record<string, unknown> {
  const inputMounts = recipe.inputs?.mounts ?? []
  return {
    extraPluginCount: extraPlugins.length,
    inputMountCount: inputMounts.length,
    stagedFileCount: stagedFiles.length,
    dependencyOverlayCount: dependencyOverlays.length,
    inputMounts: inputMounts.map((mount) => ({ target: mount.target, mode: mount.mode ?? "readwrite", type: mount.type })),
  }
}

function phasePluginActivationData(activatedPlugins: PreparedExtraPlugin[]): Record<string, unknown> {
  return {
    count: activatedPlugins.length,
    plugins: activatedPlugins.map((plugin) => ({ slug: plugin.slug, pluginFile: plugin.pluginFile })),
  }
}

function distributionRuntimeData(recipe: WorkspaceRecipe): Record<string, unknown> {
  const distribution = recipe.distribution
  if (!distribution) {
    return { applied: [], unsupported: [] }
  }

  const applied = [
    ...(Object.keys(distribution.env ?? {}).length > 0 ? [{ field: "env", action: "runtimeEnv+bootstrap", count: Object.keys(distribution.env ?? {}).length }] : []),
    ...(Object.keys(distribution.constants ?? {}).length > 0 ? [{ field: "constants", action: "bootstrap", count: Object.keys(distribution.constants ?? {}).length }] : []),
    ...((distribution.sourceMounts ?? []).map((mount, index) => ({ field: `sourceMounts[${index}]`, action: "mounted", target: mount.target, mode: mount.mode ?? "readonly" }))),
    ...((distribution.setupArtifacts ?? []).map((artifact, index) => ({ field: `setupArtifacts[${index}]`, action: "applied-by-run_distribution_setup_artifacts", name: artifact.name, type: artifact.type }))),
    ...((distribution.startupProbes ?? []).map((probe, index) => ({ field: `startupProbes[${index}]`, action: "applied-by-run_distribution_startup_probes", name: probe.name, type: probe.type }))),
  ]
  const unsupported = [
    ...(distribution.wordpress.root ? [{ field: "wordpress.root", reason: "runtime WordPress root selection is still controlled by runtime.assets.wordpressDirectory" }] : []),
    ...(distribution.wordpress.config ? [{ field: "wordpress.config", reason: "custom wp-config file declarations are not applied by this runtime subset" }] : []),
    ...(distribution.wordpress.bootstrap && distribution.wordpress.bootstrap !== "standard" ? [{ field: "wordpress.bootstrap", reason: "custom/external bootstrap modes are not applied by this runtime subset" }] : []),
    ...(distribution.wordpress.bootstrapFile ? [{ field: "wordpress.bootstrapFile", reason: "custom bootstrap files are not applied by this runtime subset" }] : []),
    ...((distribution.serviceFakes ?? []).map((fake, index) => ({ field: `serviceFakes[${index}]`, reason: `service fake '${fake.name}' is declaration-only` }))),
    ...((distribution.routeAliases ?? []).map((alias, index) => ({ field: `routeAliases[${index}]`, reason: `route alias '${alias.name ?? alias.path ?? alias.host ?? index}' is declaration-only` }))),
    ...((distribution.artifacts ?? []).map((artifact, index) => ({ field: `artifacts[${index}]`, reason: `distribution artifact '${artifact.path}' is not collected by this runtime subset` }))),
    ...((distribution.safety?.allowedHosts ?? []).map((host, index) => ({ field: `safety.allowedHosts[${index}]`, reason: `network host '${host}' is not enforced by this runtime subset` }))),
    ...((distribution.safety?.secretEnv ?? []).map((name, index) => ({ field: `safety.secretEnv[${index}]`, reason: `distribution secret env '${name}' is not resolved by this runtime subset` }))),
  ]

  return {
    name: distribution.name,
    applied,
    unsupported,
  }
}

async function inputMountMetadataWithBaseline(source: string, mount: WorkspaceRecipeMount, cleanupPaths: string[], canonicalTarget: string): Promise<Record<string, unknown> | undefined> {
  const originalTarget = normalizeSandboxPath(mount.target)
  const metadata: Record<string, unknown> = {
    ...(mount.metadata ?? {}),
    originalTarget,
    canonicalTarget,
    canonicalizedTarget: canonicalTarget !== originalTarget,
  }
  if ((mount.mode ?? "readwrite") !== "readwrite") {
    return Object.keys(metadata).length > 0 ? metadata : undefined
  }
  if (mount.captureArtifacts === false) {
    return Object.keys(metadata).length > 0 ? metadata : undefined
  }
  if (typeof metadata.baselineSource === "string" && metadata.baselineSource.length > 0) {
    return metadata
  }

  let sourceStats
  try {
    sourceStats = await stat(source)
  } catch {
    return Object.keys(metadata).length > 0 ? metadata : undefined
  }
  if (!sourceStats.isDirectory() || await hasGitMetadata(source)) {
    return Object.keys(metadata).length > 0 ? metadata : undefined
  }

  const baselineSource = await mkdtemp(join(tmpdir(), "wp-codebox-input-mount-baseline-"))
  cleanupPaths.push(baselineSource)
  await cp(source, baselineSource, {
    recursive: true,
    filter: (entry) => shouldCopyInputMountBaselineEntry(source, entry),
  })
  metadata.baselineSource = baselineSource
  metadata.baselineStrategy = "input-mount-snapshot"
  return metadata
}

async function hasGitMetadata(directory: string): Promise<boolean> {
  try {
    await stat(join(directory, ".git"))
    return true
  } catch {
    return false
  }
}

function shouldCopyInputMountBaselineEntry(sourceRoot: string, entry: string): boolean {
  const relativePath = entry.slice(sourceRoot.length).replace(/^\/+/, "")
  if (!relativePath) {
    return true
  }
  const firstSegment = relativePath.split("/")[0]
  return firstSegment !== ".git" && firstSegment !== "node_modules"
}

function activateExtraPluginCode(plugin: PreparedExtraPlugin): string {
  const pluginMetadata = {
    slug: plugin.slug,
    pluginFile: plugin.pluginFile,
    target: plugin.target,
  }
  const encodedPluginMetadata = Buffer.from(JSON.stringify(pluginMetadata), "utf8").toString("base64")
  return `${phpRuntimeRecipePluginPreloadFunction("wp_codebox_activate_plugin")}
$plugin = json_decode(base64_decode('${encodedPluginMetadata}'), true);
if (!is_array($plugin)) {
    throw new RuntimeException('Could not decode recipe plugin activation metadata.');
}
$plugin_file = ${JSON.stringify(plugin.pluginFile)};
require_once ABSPATH . 'wp-admin/includes/plugin.php';
register_shutdown_function(static function () use ($plugin, $plugin_file): void {
    $fatal = error_get_last();
    if (!is_array($fatal) || !in_array($fatal['type'] ?? 0, array(E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR, E_USER_ERROR), true)) {
        return;
    }
    $diagnostic = wp_codebox_activate_plugin_recipe_plugin_preload_diagnostic($plugin, 'activation-recipe-plugin', isset($fatal['message']) ? (string) $fatal['message'] : '');
    $message = $diagnostic['error'];
    if (preg_match('/Class "([^"]+)" not found/', $message, $matches)) {
        $diagnostic['missing_class'] = $matches[1];
        $classmap = $diagnostic['classmap']['path'];
        if (is_string($classmap) && is_file($classmap)) {
            $classmap_data = include $classmap;
            if (is_array($classmap_data) && isset($classmap_data[$diagnostic['missing_class']])) {
                $diagnostic['classmap']['entry'] = (string) $classmap_data[$diagnostic['missing_class']];
                $diagnostic['classmap']['entry_exists'] = is_file($diagnostic['classmap']['entry']);
            }
        }
        $diagnostic['class_exists'] = array(
            'without_autoload' => class_exists($diagnostic['missing_class'], false),
            'with_autoload' => class_exists($diagnostic['missing_class'], true),
        );
    }
    echo "\nWP_CODEBOX_PLUGIN_PRELOAD_DIAGNOSTIC:" . wp_json_encode(array(
        ...$diagnostic,
        'fatal_message' => $message,
    ), JSON_UNESCAPED_SLASHES) . "\n";
});
wp_codebox_activate_plugin_preload_recipe_plugin($plugin, false, 'activation-recipe-plugin', 'recipe-runtime-setup activate_plugin');
$network_wide = is_multisite() && is_network_only_plugin($plugin_file);
if (is_plugin_active($plugin_file) || is_plugin_active_for_network($plugin_file)) {
    deactivate_plugins($plugin_file, true, $network_wide);
}
$lifecycle = wp_codebox_activate_plugin_component_lifecycle_replay_prepare();
$result = activate_plugin($plugin_file, '', $network_wide, false);
wp_codebox_activate_plugin_component_lifecycle_replay_complete($lifecycle);
if (is_wp_error($result)) {
    throw new RuntimeException('Failed to activate extra plugin ' . $plugin_file . ': ' . $result->get_error_message());
}
do_action('wp_codebox_runtime_plugin_activated', $plugin_file);
echo wp_json_encode(array('activated' => $plugin_file));`
}

function activateExtraThemeCode(theme: PreparedExtraTheme): string {
  const stylesheet = theme.slug
  return `$stylesheet = ${JSON.stringify(stylesheet)};
$theme = wp_get_theme($stylesheet);
if (!$theme->exists()) {
    throw new RuntimeException('Recipe extra theme is not available for activation: ' . $stylesheet);
}
if ($theme->errors()) {
    throw new RuntimeException('Recipe extra theme has errors: ' . $stylesheet . ': ' . $theme->errors()->get_error_message());
}
switch_theme($stylesheet);
if (get_stylesheet() !== $stylesheet) {
    throw new RuntimeException('Failed to activate extra theme: ' . $stylesheet);
}
do_action('wp_codebox_runtime_theme_activated', $stylesheet);
echo wp_json_encode(array('activated' => $stylesheet));`
}
