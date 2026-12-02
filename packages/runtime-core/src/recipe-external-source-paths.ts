import { isAbsolute, join, relative, resolve } from "node:path"
import { pathIsWithinRoot } from "./file-tree-policy.js"
import { normalizeReviewerSafePath } from "./recipe-source-packages.js"
import type { WorkspaceRecipeExtraPlugin } from "./runtime-contracts.js"

interface RecipeExternalSourcePath {
  source?: string
  sourcePath?: string
  sourceRoot?: string
  sourceSubpath?: string
  sourceSubdir?: string
  originalSource?: string
}

export function resolveExternalSourceRef(ref: RecipeExternalSourcePath, inputName: string): string {
  if (ref.source !== undefined) {
    return ref.source
  }
  if (ref.sourcePath !== undefined) {
    return ref.sourcePath
  }
  throw new Error(`Recipe ${inputName} entries must include source or sourcePath`)
}

export function resolveExternalSourceRoot(ref: RecipeExternalSourcePath, inputName: string, recipeDirectory = "."): string {
  if (ref.sourcePath) {
    return ref.sourcePath
  }

  if (ref.sourceRoot && externalSourceRootContainsSource(ref, inputName, ref.sourceRoot, recipeDirectory)) {
    return ref.sourceRoot
  }

  return ref.originalSource ?? resolveExternalSourceRef(ref, inputName)
}

export function resolveExternalSourceSubpath(ref: RecipeExternalSourcePath, inputName: string, recipeDirectory: string, implicitRoot?: string): string {
  const explicitSubpath = ref.sourceSubdir ?? ref.sourceSubpath
  const declaredSourceRoot = ref.sourcePath ?? ref.sourceRoot ?? implicitRoot
  if (explicitSubpath && declaredSourceRoot && externalSourceRootContainsSource(ref, inputName, declaredSourceRoot, recipeDirectory)) {
    return normalizeExternalSourceSubpath(explicitSubpath, inputName)
  }

  const sourceRoot = resolveExternalSourceRoot(ref, inputName, recipeDirectory)
  const sourceRef = resolveExternalSourceRef(ref, inputName)
  if (sourceRoot === sourceRef || !externalSourceRootContainsSource(ref, inputName, sourceRoot, recipeDirectory)) {
    return ""
  }
  const relativePath = relative(resolve(recipeDirectory, sourceRoot), resolve(recipeDirectory, sourceRef))
  return relativePath ? normalizeReviewerSafePath(relativePath) : ""
}

function externalSourceRootContainsSource(ref: RecipeExternalSourcePath, inputName: string, sourceRoot: string, recipeDirectory: string): boolean {
  return pathIsWithinRoot(resolve(recipeDirectory, resolveExternalSourceRef(ref, inputName)), resolve(recipeDirectory, sourceRoot))
}

export function normalizeExternalSourceSubpath(value: string, inputName: string): string {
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

export function recipeExtraPluginSourceSubpath(plugin: WorkspaceRecipeExtraPlugin, recipeDirectory: string): string {
  // A bare source can be the root of a nested plugin. Preserve root inference
  // for prepared sources carrying originalSource provenance.
  const implicitRoot = plugin.originalSource === undefined ? plugin.source : undefined
  return resolveExternalSourceSubpath(plugin, "extra_plugins", recipeDirectory, implicitRoot)
}

export function applyRecipeSourceSubpath(source: string, sourceSubpath: string): string {
  return sourceSubpath ? join(source, sourceSubpath) : source
}

export function localRecipeExtraPluginSource(plugin: WorkspaceRecipeExtraPlugin, recipeDirectory: string): string {
  const sourceSubpath = recipeExtraPluginSourceSubpath(plugin, recipeDirectory)
  const source = sourceSubpath
    ? resolveExternalSourceRoot(plugin, "extra_plugins", recipeDirectory)
    : resolveExternalSourceRef(plugin, "extra_plugins")
  return applyRecipeSourceSubpath(resolve(recipeDirectory, source), sourceSubpath)
}
