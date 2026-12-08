import { createAjv2020 } from "./ajv-loader.js"
import type { ErrorObject } from "ajv"

import type { WorkspaceRecipe, WorkspaceRecipeDeclaredArtifact, WorkspaceRecipeTypedArtifact } from "./runtime-contracts.js"

export type WorkspaceRecipeJsonSchema = Record<string, unknown>

export interface WorkspaceRecipeCommandJsonSchemaDescriptor {
  id: string
}

export interface WorkspaceRecipeJsonSchemaOptions {
  recipeCommandIds?: readonly string[]
  recipeCommands?: readonly WorkspaceRecipeCommandJsonSchemaDescriptor[]
  runtimeBackendKinds?: readonly string[]
  runtimeWordPressInstallModes?: readonly string[]
  runtimeOverlayKinds?: readonly string[]
  runtimeOverlayLibraries?: readonly string[]
  runtimeOverlayStrategies?: readonly string[]
}

export interface WorkspaceRecipeJsonSchemaValidationIssue {
  path: string
  keyword: string
  message: string
}

export interface WorkspaceRecipeJsonSchemaValidationResult {
  valid: boolean
  issues: WorkspaceRecipeJsonSchemaValidationIssue[]
}

export interface AssertWorkspaceRecipeJsonSchemaOptions extends WorkspaceRecipeJsonSchemaOptions {
  recipePath?: string
}

export class RecipeJsonSchemaValidationError extends Error {
  readonly code = "recipe-json-schema-validation-failed"
  readonly issues: WorkspaceRecipeJsonSchemaValidationIssue[]

  constructor(message: string, issues: WorkspaceRecipeJsonSchemaValidationIssue[]) {
    super(message)
    this.name = "RecipeJsonSchemaValidationError"
    this.issues = issues
  }
}

export type WorkspaceRecipeRuntimeCollectedArtifact =
  | { kind: "path"; index: number; artifact: WorkspaceRecipeDeclaredArtifact }
  | { kind: "typed"; index: number; artifact: WorkspaceRecipeTypedArtifact }

const defaultRuntimeWordPressInstallModes = ["install-from-existing-files", "install-from-existing-files-if-needed", "do-not-attempt-installing"] as const
const defaultRuntimeOverlayKinds = ["bundled-library", "runtime-overlay-bundle"] as const
const defaultRuntimeOverlayLibraries = ["php-ai-client"] as const
const defaultRuntimeOverlayStrategies = ["wordpress-scoped-bundle"] as const

export function validateWorkspaceRecipeJsonSchema(recipe: unknown, options: WorkspaceRecipeJsonSchemaOptions = {}): WorkspaceRecipeJsonSchemaValidationResult {
  const validate = createAjv2020({ strict: false }).compile(createWorkspaceRecipeJsonSchema(options))
  const valid = validate(recipe) === true
  return {
    valid,
    issues: valid ? [] : workspaceRecipeJsonSchemaIssues(validate.errors ?? []),
  }
}

export function assertWorkspaceRecipeJsonSchema(recipe: unknown, options: AssertWorkspaceRecipeJsonSchemaOptions = {}): asserts recipe is WorkspaceRecipe {
  const result = validateWorkspaceRecipeJsonSchema(recipe, options)
  if (result.valid) {
    return
  }

  const location = options.recipePath ? ` in ${options.recipePath}` : ""
  const details = result.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")
  throw new RecipeJsonSchemaValidationError(`Recipe JSON schema validation failed${location}: ${details}`, result.issues)
}

export function workspaceRecipeRuntimeCollectedArtifacts(recipe: WorkspaceRecipe): WorkspaceRecipeRuntimeCollectedArtifact[] {
  const paths = recipe.artifacts?.paths ?? []
  return [
    ...paths.map((artifact, index): WorkspaceRecipeRuntimeCollectedArtifact => ({ kind: "path", index, artifact })),
    ...(recipe.artifacts?.typed ?? []).map((artifact, index): WorkspaceRecipeRuntimeCollectedArtifact => ({ kind: "typed", index: paths.length + index, artifact })),
  ]
}

function workspaceRecipeJsonSchemaIssues(errors: ErrorObject[]): WorkspaceRecipeJsonSchemaValidationIssue[] {
  return errors.map((error) => ({
    path: jsonPointerToJsonPath(error.instancePath, error),
    keyword: error.keyword,
    message: error.message ?? `failed ${error.keyword} validation`,
  }))
}

function jsonPointerToJsonPath(pointer: string, error: ErrorObject): string {
  const segments = pointer.split("/").filter(Boolean).map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
  if (error.keyword === "required" && typeof error.params.missingProperty === "string") {
    segments.push(error.params.missingProperty)
  }
  if ((error.keyword === "additionalProperties" || error.keyword === "unevaluatedProperties") && typeof error.params.additionalProperty === "string") {
    segments.push(error.params.additionalProperty)
  }
  let path = "$"
  for (const segment of segments) {
    path += /^\d+$/.test(segment) ? `[${segment}]` : `.${segment}`
  }
  return path
}

export function createWorkspaceRecipeJsonSchema(options: WorkspaceRecipeJsonSchemaOptions = {}): WorkspaceRecipeJsonSchema {
  const recipeCommandIds = options.recipeCommandIds ?? options.recipeCommands?.map((command) => command.id)
  const commandSchema = recipeCommandIds && recipeCommandIds.length > 0
    ? { anyOf: [{ enum: [...recipeCommandIds] }, { type: "string", pattern: "^host/[A-Za-z0-9._/-]+$" }] }
    : { type: "string" }

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "wp-codebox/workspace-recipe/v1",
    title: "WP Codebox workspace recipe",
    type: "object",
    additionalProperties: false,
    required: ["schema", "workflow"],
    properties: {
      schema: { const: "wp-codebox/workspace-recipe/v1" },
      distribution: { $ref: "#/$defs/distribution" },
      runtime: {
        type: "object",
        additionalProperties: false,
        properties: {
          backend: runtimeBackendSchema(options.runtimeBackendKinds),
          name: { type: "string" },
          wp: { type: "string" },
          phpVersion: {
            type: "string",
            pattern: "^[0-9]+\\.[0-9]+$",
            description: "PHP runtime version passed to WordPress Playground, for example 8.3 or 8.4.",
          },
          workers: {
            anyOf: [
              { type: "integer", minimum: 1, maximum: 64 },
              { const: "auto" },
            ],
            description: "Runtime request worker count. Omit to use the backend default.",
          },
          wordpressInstallMode: {
            enum: enumValues(options.runtimeWordPressInstallModes, defaultRuntimeWordPressInstallModes),
            description: "Controls how Playground prepares a mounted WordPress directory. Use do-not-attempt-installing for custom distributions that own their own boot/readiness probes.",
          },
          databaseSetup: {
            enum: ["runtime-managed", "custom-drop-in"],
            description: "Select custom-drop-in when a recipe-mounted db.php owns the WordPress database boundary.",
          },
          blueprint: { type: "object" },
          preview: { $ref: "#/$defs/runtimePreview" },
          assets: { $ref: "#/$defs/runtimeAssets" },
          extensions: {
            type: "array",
            description: "External PHP.wasm extension manifests loaded before PHP starts. External extensions require a JSPI runtime.",
            items: { $ref: "#/$defs/phpWasmExtensionManifest" },
          },
          bundledExtensions: {
            type: "array",
            description: "Allowlisted PHP extensions bundled with the Playground runtime.",
            items: { enum: ["intl", "redis", "memcached", "xdebug"] },
          },
          hostProcess: {
            enum: ["none", "shell"],
            description: "Host process execution for PHP exec()/proc_open(). none (default) keeps Playground's sandboxed spawn handler. shell runs commands through the host /bin/sh -c with the run environment and a shared per-run temp directory; enable only for trusted review and gate runs.",
          },
          backendPackage: { $ref: "#/$defs/runtimeBackendPackage" },
          stack: { $ref: "#/$defs/runtimeStack" },
          hostNodeHeap: {
            type: "object",
            additionalProperties: false,
            required: ["minimumMiB", "maximumMiB"],
            properties: {
              minimumMiB: { type: "integer", minimum: 256, maximum: 16384 },
              maximumMiB: { type: "integer", minimum: 256, maximum: 16384 },
            },
          },
          overlays: {
            type: "array",
            description: "Typed runtime overlays prepared by WP Codebox before mounting into Playground.",
            items: { $ref: "#/$defs/runtimeOverlay" },
          },
        },
      },
      inputs: {
        type: "object",
        additionalProperties: false,
        properties: {
          mounts: {
            type: "array",
            items: { $ref: "#/$defs/mount" },
          },
          workspaces: {
            type: "array",
            items: { $ref: "#/$defs/workspace" },
          },
          workspace_preloads: {
            type: "array",
            description: "Generic runtime workspace preload artifact contracts materialized into sandbox workspace mounts.",
            items: { $ref: "#/$defs/workspacePreload" },
          },
          extra_plugins: {
            type: "array",
            items: { $ref: "#/$defs/extraPlugin" },
          },
          extra_themes: {
            type: "array",
            description: "Themes materialized from a local directory, local zip, or generic HTTPS zip URL and mounted into wp-content/themes, sharing the extra_plugins source-resolution and sha256 pinning layer.",
            items: { $ref: "#/$defs/extraTheme" },
          },
          component_manifest: { $ref: "#/$defs/componentManifest" },
          dependency_overlays: {
            type: "array",
            description: "Typed local dependency overlays mounted into a consumer plugin before setup, activation, and workflow steps.",
            items: { $ref: "#/$defs/dependencyOverlay" },
          },
          runtimeEnv: {
            type: "object",
            description: "Non-secret runtime environment values exposed to sandbox PHP before WordPress and provider plugins load. Secret values must use secretEnv.",
            additionalProperties: { type: "string" },
          },
          secretEnv: {
            type: "array",
            items: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
          },
          services: {
            type: "array",
            description: "Disposable host services provisioned before runtime creation. Outputs must be explicitly mapped into runtime environment variable names.",
            items: { $ref: "#/$defs/runtimeService" },
            allOf: [{
              contains: { type: "object", properties: { configuration: { type: "object", properties: { provider: { const: "native" } }, required: ["provider"] } }, required: ["configuration"] },
              minContains: 0,
              maxContains: 2,
            }],
          },
          externalServices: {
            type: "array",
            description: "Declared external service boundaries used for reviewer-safe browser and recipe evidence correlation. Secret material is represented by environment variable names only.",
            items: { $ref: "#/$defs/externalServiceBoundary" },
          },
          pluginRuntime: { $ref: "#/$defs/pluginRuntime" },
          fixtureDatabases: {
            type: "array",
            description: "Fixture database declarations imported into the sandbox with deterministic reset metadata. Sources are local recipe files; no production database access is implied.",
            items: { $ref: "#/$defs/fixtureDatabase" },
          },
          fixtureUsers: {
            type: "array",
            description: "Named WordPress fixture users/roles that recipe commands can resolve with user=<name> or through a named user session.",
            items: { $ref: "#/$defs/fixtureUser" },
          },
          userSessions: {
            type: "array",
            description: "Named command execution sessions that reference fixture users. Cookie/token/storage-state artifacts remain redaction-required metadata.",
            items: { $ref: "#/$defs/userSession" },
          },
          browserActors: {
            type: "array",
            description: "Named browser actors explicitly bound to declared userSessions for coordinated browser scenarios.",
            items: { $ref: "#/$defs/browserActor" },
          },
          siteSeeds: {
            type: "array",
            description: "Explicit site/content seed declarations. Local JSON fixture seeds are imported into the sandbox before workflow steps. Parent-site declarations remain bounded, auditable metadata until export support lands.",
            items: { $ref: "#/$defs/siteSeed" },
          },
          stagedFiles: {
            type: "array",
            description: "Local recipe-owned files or directories copied into absolute sandbox paths before workflow steps execute.",
            items: { $ref: "#/$defs/stagedFile" },
          },
          sourcePackages: {
            type: "array",
            description: "Local source packages materialized below the sandbox workspace with safe allow/deny filters and provenance metadata.",
            items: { $ref: "#/$defs/sourcePackage" },
          },
          agent_bundles: {
            type: "array",
            description: "Runtime agent bundles to import into the sandbox before invoking the selected runtime agent.",
            items: { $ref: "#/$defs/agentBundle" },
          },
          inherit: { $ref: "#/$defs/inheritanceRequest" },
          inheritance: { $ref: "#/$defs/inheritanceResolution" },
        },
      },
      workflow: {
        type: "object",
        additionalProperties: false,
        required: ["steps"],
        properties: {
          before: {
            type: "array",
            items: { $ref: "#/$defs/step" },
          },
          steps: {
            type: "array",
            minItems: 1,
            items: { $ref: "#/$defs/step" },
          },
          after: {
            type: "array",
            items: { $ref: "#/$defs/step" },
          },
        },
      },
      fuzzRun: { $ref: "#/$defs/fuzzRun" },
      adversarialCampaigns: {
        type: "array",
        minItems: 1,
        maxItems: 32,
        items: { $ref: "#/$defs/adversarialRecipeCampaign" },
      },
      artifacts: {
        type: "object",
        additionalProperties: false,
        properties: {
          directory: { type: "string" },
          verify: { $ref: "#/$defs/artifactVerifier" },
          workspacePolicy: { $ref: "#/$defs/workspacePolicyArtifact" },
          paths: {
            type: "array",
            description: "Sandbox artifact paths declared by the recipe for structured post-run collection.",
            items: { $ref: "#/$defs/declaredArtifact" },
          },
          typed: {
            type: "array",
            description: "Typed sandbox output artifacts materialized into the artifact bundle and indexed by name/type.",
            items: { $ref: "#/$defs/typedArtifact" },
          },
        },
      },
      probes: {
        type: "array",
        description: "Recipe-defined post-startup probes executed after workflow steps and before artifact finalization.",
        items: { $ref: "#/$defs/recipeProbe" },
      },
      metadata: { $ref: "#/$defs/metadata" },
    },
    $defs: {
      artifactVerifier: {
        oneOf: [
          { type: "boolean" },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              enabled: { type: "boolean" },
              strict: { type: "boolean" },
            },
          },
        ],
      },
      workspacePolicyArtifact: {
        oneOf: [
          { type: "boolean" },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              enabled: { type: "boolean" },
              strict: { type: "boolean" },
              writableRoots: { type: "array", items: { type: "string" } },
              hiddenPaths: { type: "array", items: { type: "string" } },
              gitBacked: { type: "boolean" },
            },
          },
        ],
      },
      metadata: {
        type: "object",
        additionalProperties: true,
      },
      componentManifest: {
        type: "object",
        additionalProperties: false,
        required: ["schema"],
        properties: {
          schema: { const: "wp-codebox/component-manifest/v1" },
          components: { type: "array", items: { $ref: "#/$defs/componentManifestEntry" } },
          providers: { type: "array", items: { $ref: "#/$defs/componentManifestEntry" } },
        },
      },
      componentManifestEntry: {
        type: "object",
        additionalProperties: false,
        properties: {
          slug: { type: "string" },
          source: { type: "string" },
          mountedPath: { type: "string" },
          entrypoint: { type: "string" },
          pluginFile: { type: "string" },
          loadAs: { enum: ["plugin", "mu-plugin"] },
          activate: { type: "boolean" },
          contractIndex: { type: "integer", minimum: 0 },
          requestedPath: { type: "string" },
          provenance: { $ref: "#/$defs/metadata" },
        },
      },
      distribution: {
        type: "object",
        additionalProperties: false,
        required: ["name", "wordpress"],
        description: "Generic external WordPress distribution declaration. Distribution-specific semantics live in recipe packs; WP Codebox only plans and validates the substrate.",
        properties: {
          name: { type: "string" },
          sourceMounts: {
            type: "array",
            items: { $ref: "#/$defs/distributionSourceMount" },
          },
          wordpress: { $ref: "#/$defs/distributionWordPress" },
          env: { $ref: "#/$defs/distributionScalarMap" },
          constants: { $ref: "#/$defs/distributionScalarMap" },
          serviceFakes: {
            type: "array",
            items: { $ref: "#/$defs/distributionServiceFake" },
          },
          routeAliases: {
            type: "array",
            items: { $ref: "#/$defs/distributionRouteAlias" },
          },
          setupArtifacts: {
            type: "array",
            description: "Recipe-local setup artifacts applied inside the local sandbox before distribution startup probes.",
            items: { $ref: "#/$defs/distributionSetupArtifact" },
          },
          startupProbes: {
            type: "array",
            items: { $ref: "#/$defs/distributionStartupProbe" },
          },
          artifacts: {
            type: "array",
            items: { $ref: "#/$defs/distributionArtifact" },
          },
          safety: { $ref: "#/$defs/distributionSafety" },
        },
      },
      distributionScalarMap: {
        type: "object",
        additionalProperties: {
          type: ["string", "number", "boolean", "null"],
        },
      },
      distributionSourceMount: {
        type: "object",
        additionalProperties: false,
        required: ["source", "target"],
        properties: {
          type: { enum: ["directory", "file"] },
          source: { type: "string" },
          target: { type: "string", pattern: "^/" },
          mode: { enum: ["readonly", "readwrite"] },
          metadata: { $ref: "#/$defs/metadata" },
          role: { type: "string" },
          ref: { type: "string" },
        },
      },
      distributionWordPress: {
        type: "object",
        additionalProperties: false,
        required: ["root"],
        properties: {
          root: { type: "string", pattern: "^/" },
          bootstrap: { type: "string" },
          config: { type: "string" },
          bootstrapFile: { type: "string" },
        },
      },
      distributionServiceFake: {
        type: "object",
        additionalProperties: false,
        required: ["name", "source"],
        properties: {
          name: { type: "string" },
          source: { type: "string" },
          load: { enum: ["pre-bootstrap", "mu-plugin", "manual"] },
          sideEffectsArtifact: { type: "string" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      distributionRouteAlias: {
        type: "object",
        additionalProperties: false,
        required: ["target"],
        properties: {
          name: { type: "string" },
          host: { type: "string" },
          path: { type: "string", pattern: "^/" },
          target: { type: "string" },
          targetType: { type: "string" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      distributionStartupProbe: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type"],
        properties: {
          name: { type: "string" },
          type: { enum: ["http", "browser", "wp-cli", "php"] },
          url: { type: "string" },
          command: { type: "string" },
          code: { type: "string" },
          expectStatus: { type: "integer", minimum: 100, maximum: 599 },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      distributionSetupArtifact: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type", "source"],
        properties: {
          name: { type: "string" },
          type: { enum: ["sql"] },
          source: { type: "string" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      distributionArtifact: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          path: { type: "string" },
          kind: { type: "string" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      distributionSafety: {
        type: "object",
        additionalProperties: false,
        properties: {
          network: { enum: ["deny", "declared"] },
          allowedHosts: { type: "array", items: { type: "string" } },
          secretEnv: { type: "array", items: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" } },
        },
      },
      runtimePreview: {
        type: "object",
        additionalProperties: false,
        description: "Recipe-declared preview defaults. CLI preview flags override these values for a run.",
        properties: {
          publicUrl: {
            type: "string",
            description: "Public http/https preview URL used for metadata and relative browser-probe URL resolution.",
          },
          siteUrl: {
            type: "string",
            description: "Optional WordPress site URL passed to the sandbox. Defaults to publicUrl or the local preview URL.",
          },
          port: {
            type: "integer",
            minimum: 1,
            maximum: 65535,
            description: "Optional fixed local preview proxy port.",
          },
          bind: {
            type: "string",
            description: "Optional fixed-port preview proxy bind host or IP. Requires port.",
          },
          lease: {
            type: "object",
            description: "Optional wp-codebox/preview-lease/v1 envelope for external tunnel/public URL handoff metadata. WP Codebox accepts and reports the lease but does not create a tunnel.",
          },
        },
      },
      runtimeAssets: {
        type: "object",
        additionalProperties: false,
        description: "Pre-resolved runtime assets. Use local paths or URLs to make recipe startup deterministic without live release metadata lookups.",
        properties: {
          wordpressDirectory: {
            type: "string",
            description: "Local WordPress source directory mounted at /wordpress before Playground installs or boots WordPress. Use a disposable source snapshot because Playground may write setup files into the mounted tree.",
          },
          wordpressZip: {
            type: "string",
            description: "Local path or HTTP(S) URL for a WordPress release zip used to boot the Playground runtime.",
          },
        },
      },
      phpWasmExtensionManifest: {
        type: "object",
        additionalProperties: false,
        required: ["manifest"],
        properties: {
          manifest: { type: "string", minLength: 1, description: "HTTPS URL or recipe-local path to a PHP.wasm extension manifest." },
        },
      },
      mount: {
        type: "object",
        additionalProperties: false,
        required: ["source", "target"],
        properties: {
          type: { enum: ["directory", "file"] },
          source: { type: "string" },
          target: { type: "string", pattern: "^/" },
          mode: { enum: ["readonly", "readwrite"] },
          captureArtifacts: { type: "boolean" },
          phase: { enum: ["pre-install", "post-install"] },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      externalServiceBoundary: {
        type: "object",
        additionalProperties: false,
        required: ["id", "environment", "writes"],
        properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          label: { type: "string" },
          environment: { enum: ["local", "fixture", "staging", "production", "external"] },
          allowedHosts: { type: "array", items: { type: "string" } },
          blockedHosts: { type: "array", items: { type: "string" } },
          writes: { enum: ["forbidden", "record-only", "allowed-with-approval"] },
          secretEnv: { type: "array", items: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" } },
          redaction: {
            type: "object",
            additionalProperties: false,
            required: ["policy"],
            properties: {
              policy: { enum: ["metadata-only", "redact-fields", "omit"] },
              fields: { type: "array", items: { type: "string" } },
            },
          },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeStack: {
        type: "object",
        additionalProperties: false,
        description: "Explicit runtime stack overlays mounted before recipe workspaces, plugins, and workflow steps. Use this to test alternate WordPress core or bundled dependency refs without consumer-specific shims.",
        properties: {
          mounts: {
            type: "array",
            items: { $ref: "#/$defs/mount" },
          },
        },
      },
      runtimeBackendPackage: {
        type: "object",
        additionalProperties: true,
        required: ["kind", "source"],
        description: "Optional local backend package or entrypoint used to boot the runtime. This selects the backend package itself and is separate from /wordpress filesystem overlays.",
        properties: {
          kind: { type: "string", minLength: 1 },
          source: { type: "string" },
          package: { type: "string" },
          entrypoint: { type: "string" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeOverlay: {
        type: "object",
        properties: {
          library: { enum: enumValues(options.runtimeOverlayLibraries, defaultRuntimeOverlayLibraries) },
        },
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "library", "source", "strategy"],
            properties: {
              kind: { enum: enumValues(options.runtimeOverlayKinds, defaultRuntimeOverlayKinds) },
              library: { enum: enumValues(options.runtimeOverlayLibraries, defaultRuntimeOverlayLibraries) },
              source: { type: "string" },
              target: { type: "string", pattern: "^/" },
              strategy: { enum: enumValues(options.runtimeOverlayStrategies, defaultRuntimeOverlayStrategies) },
              metadata: { $ref: "#/$defs/metadata" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["kind", "bundle"],
            properties: {
              kind: { const: "runtime-overlay-bundle" },
              bundle: { $ref: "#/$defs/runtimeOverlayBundle" },
              metadata: { $ref: "#/$defs/metadata" },
            },
          },
        ],
      },
      runtimeOverlayBundle: {
        type: "object",
        additionalProperties: false,
        required: ["schema", "id"],
        description: "Generic runtime overlay bundle metadata. Execution semantics stay with runtime backends; unsupported gaps are explicit and fail closed.",
        properties: {
          schema: { const: "wp-codebox/runtime-overlay-bundle/v1" },
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          description: { type: "string" },
          files: { type: "array", items: { $ref: "#/$defs/runtimeOverlayBundleFile" } },
          configPreludes: { type: "array", items: { $ref: "#/$defs/runtimeOverlayBundleConfigPrelude" } },
          localRoutes: { type: "array", items: { $ref: "#/$defs/runtimeOverlayBundleLocalRoute" } },
          patches: { type: "array", items: { $ref: "#/$defs/runtimeOverlayBundlePatch" } },
          capabilities: { $ref: "#/$defs/runtimeOverlayBundleCapabilities" },
          unsupportedGaps: { type: "array", items: { $ref: "#/$defs/runtimeOverlayBundleUnsupportedGap" } },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeOverlayBundleFile: {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        anyOf: [{ required: ["source"] }, { required: ["contents"] }],
        properties: {
          path: { type: "string", pattern: "^/" },
          source: { type: "string" },
          contents: { type: "string" },
          mode: { enum: ["readonly", "readwrite"] },
          sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeOverlayBundleConfigPrelude: {
        type: "object",
        additionalProperties: false,
        required: ["target"],
        anyOf: [{ required: ["source"] }, { required: ["contents"] }],
        properties: {
          target: { type: "string" },
          source: { type: "string" },
          contents: { type: "string" },
          order: { type: "integer" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeOverlayBundleLocalRoute: {
        type: "object",
        additionalProperties: false,
        required: ["path", "target", "localOnly"],
        properties: {
          path: { type: "string", pattern: "^/" },
          target: { type: "string" },
          methods: { type: "array", items: { type: "string" } },
          localOnly: { const: true },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeOverlayBundlePatch: {
        type: "object",
        additionalProperties: false,
        required: ["id", "source"],
        properties: {
          id: { type: "string" },
          source: { type: "string" },
          appliesTo: { type: "string" },
          sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeOverlayBundleCapabilities: {
        type: "object",
        additionalProperties: false,
        properties: {
          provided: { type: "array", items: { type: "string" } },
          required: { type: "array", items: { type: "string" } },
          optional: { type: "array", items: { type: "string" } },
        },
      },
      runtimeOverlayBundleUnsupportedGap: {
        type: "object",
        additionalProperties: false,
        required: ["capability", "reason", "failureMode"],
        properties: {
          capability: { type: "string" },
          reason: { type: "string" },
          failureMode: { const: "fail-closed" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      workspace: {
        type: "object",
        additionalProperties: false,
        required: ["seed"],
        properties: {
          target: { type: "string", pattern: "^/" },
          mode: { enum: ["readonly", "readwrite"] },
          sourceMode: { enum: ["repo-backed", "site-backed"] },
          seed: { $ref: "#/$defs/workspaceSeed" },
        },
      },
      workspaceSeed: {
        type: "object",
        additionalProperties: false,
        required: ["type"],
        properties: {
          type: { enum: ["plugin_scaffold", "theme_scaffold", "directory"] },
          slug: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
          name: { type: "string" },
          source: { type: "string" },
          excludePaths: { type: "array", items: { type: "string" } },
        },
      },
      workspacePreload: {
        type: "object",
        additionalProperties: false,
        required: ["type", "payload"],
        properties: {
          type: { const: "agent-runtime/workspace-preload" },
          slug: { type: "string" },
          source: { type: "string" },
          payload: {
            type: "object",
            additionalProperties: false,
            required: ["schema", "repositories"],
            properties: {
              schema: { const: "agent-runtime/workspace-preload/v1" },
              repositories: {
                type: "array",
                minItems: 1,
                items: { $ref: "#/$defs/workspacePreloadRepository" },
              },
              meta: { $ref: "#/$defs/metadata" },
            },
          },
          provenance: { $ref: "#/$defs/metadata" },
        },
      },
      workspacePreloadRepository: {
        type: "object",
        additionalProperties: false,
        required: ["name", "url"],
        properties: {
          name: { type: "string", pattern: "^[a-z0-9-]+$" },
          url: {
            type: "string",
            anyOf: [
              { pattern: "^https://" },
              { pattern: "^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+\\.git$" },
            ],
          },
          ref: { type: "string" },
        },
      },
      extraPlugin: {
        type: "object",
        additionalProperties: false,
        anyOf: [{ required: ["source"] }, { required: ["sourcePath"] }],
        properties: {
          source: {
            type: "string",
            description: "Local plugin directory path, WordPress.org plugin zip URL, or generic HTTPS zip URL.",
          },
          sourcePath: {
            type: "string",
            description: "Local source root path. Use sourceSubdir when the plugin lives below this root in a monorepo.",
          },
          sourceRoot: { type: "string" },
          sourceSubpath: { type: "string" },
          sourceSubdir: { type: "string" },
          originalSource: { type: "string" },
          slug: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
          mountSlug: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
          pluginFile: { type: "string" },
          activate: { type: "boolean" },
          loadAs: { enum: ["plugin", "mu-plugin"] },
          composer: {
            enum: ["install"],
            description: "Explicitly run Composer install in a staged copy of a local plugin when vendor/autoload.php is missing.",
          },
          sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      extraTheme: {
        type: "object",
        additionalProperties: false,
        anyOf: [{ required: ["source"] }, { required: ["sourcePath"] }],
        properties: {
          source: {
            type: "string",
            description: "Local theme directory path, local theme zip path, or generic HTTPS zip URL.",
          },
          sourcePath: {
            type: "string",
            description: "Local source root path. Use sourceSubdir when the theme lives below this root in a monorepo.",
          },
          sourceRoot: { type: "string" },
          sourceSubpath: { type: "string" },
          sourceSubdir: { type: "string" },
          originalSource: { type: "string" },
          slug: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
          mountSlug: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
          activate: { type: "boolean" },
          sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      dependencyOverlay: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "package", "source", "consumer"],
        properties: {
          kind: { const: "composer-package" },
          package: { type: "string", pattern: "^[a-z0-9_.-]+/[a-z0-9_.-]+$" },
          source: { type: "string" },
          reference: {
            type: "string",
            pattern: "^[a-fA-F0-9]{40,64}$",
            description: "Optional immutable source reference. When omitted, a clean local Git checkout may supply the reference.",
          },
          consumer: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      pluginRuntime: {
        type: "object",
        additionalProperties: false,
        description: "Generic runtime options for heavyweight plugin stacks. Consumers can tune PHP/WP config, run ordered setup hooks, and declare health probes without consumer-specific semantics.",
        properties: {
          label: { type: "string" },
          php: {
            type: "object",
            additionalProperties: false,
            properties: {
              memoryLimit: { type: "string", pattern: "^[0-9]+[KMG]?$" },
              maxExecutionTime: { type: "integer", minimum: 0, maximum: 3600 },
              iniEntries: {
                type: "object",
                additionalProperties: {
                  type: ["string", "number", "boolean", "null"],
                },
              },
              bootstrapIniEntries: {
                type: "object",
                description: "PHP.ini entries written before PHP WASM initializes. Use this for settings that must override PHP WASM's generated default php.ini, such as opcache file-cache behavior.",
                additionalProperties: {
                  type: ["string", "number", "boolean", "null"],
                },
              },
            },
          },
          wpConfigDefines: {
            type: "object",
            additionalProperties: {
              type: ["string", "number", "boolean", "null"],
            },
          },
          setup: {
            type: "array",
            items: { $ref: "#/$defs/step" },
          },
          healthProbes: {
            type: "array",
            items: { $ref: "#/$defs/pluginRuntimeHealthProbe" },
          },
        },
      },
      agentBundle: {
        type: "object",
        additionalProperties: false,
        anyOf: [
          { required: ["source"] },
          { required: ["bundle"] },
        ],
        properties: {
          source: {
            type: "string",
            description: "Runtime agent bundle source: local directory, .zip, .json, or remote URL.",
          },
          bundle: {
            type: "object",
            description: "Inline runtime agent bundle JSON staged into the sandbox and imported through the runtime bundle importer.",
          },
          slug: { type: "string" },
          on_conflict: { enum: ["error", "skip", "upgrade"] },
          owner_id: { type: "integer", minimum: 1 },
          token_env: {
            type: "string",
            description: "Environment variable or PHP constant name used by the runtime bundle importer for private source resolution.",
          },
        },
      },
      pluginRuntimeHealthProbe: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type"],
        properties: {
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          type: { enum: ["plugin-active", "php", "wp-cli"] },
          pluginFile: { type: "string" },
          code: { type: "string" },
          command: { type: "string" },
        },
      },
      fixtureDatabase: {
        type: "object",
        additionalProperties: false,
        required: ["name", "version", "source"],
        properties: {
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          version: { type: "string", minLength: 1 },
          source: { type: "string" },
          format: { const: "sql" },
          reset: {
            type: "object",
            additionalProperties: false,
            properties: {
              strategy: { enum: ["none", "truncate-tables"] },
              tables: { type: "array", items: { type: "string", pattern: "^[A-Za-z0-9_$]+$" }, maxItems: 100 },
            },
          },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      runtimeService: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "outputs"],
        properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          kind: { enum: ["mysql", "redis", "smtp", "http"] },
          configuration: {
            type: "object",
            additionalProperties: false,
            properties: {
              provider: { enum: ["docker", "external", "native"] },
              externalService: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
              engine: { enum: ["mysql", "mariadb"] },
              storage: { enum: ["tmpfs", "disk"] },
              rootAuthentication: { enum: ["generated-password", "empty-password"] },
              foreignKeyTargetPolicy: { enum: ["unique-only", "indexed"] },
              hostEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
              portEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
              usernameEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
              passwordEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
              image: { type: "string", minLength: 1 },
              responseStatus: { type: "integer", minimum: 100, maximum: 599 },
              responseBody: { type: "string", maxLength: 65536 },
            },
            allOf: [{
              if: { properties: { provider: { const: "external" } }, required: ["provider"] },
              then: { required: ["externalService", "hostEnv", "usernameEnv", "passwordEnv"] },
            }, {
              if: { properties: { provider: { const: "native" } }, required: ["provider"] },
              then: { required: ["engine"], properties: { engine: { const: "mariadb" } } },
            }],
          },
          outputs: {
            type: "object",
            minProperties: 1,
            additionalProperties: {
              anyOf: [
                { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
                { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" } },
              ],
            },
          },
        },
      },
      fixtureUser: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: { type: "string", minLength: 1, pattern: "^[A-Za-z0-9._-]+$" },
          userId: { type: "integer", minimum: 1 },
          username: { type: "string", minLength: 1 },
          email: { type: "string", minLength: 1 },
          role: { type: "string", minLength: 1 },
          displayName: { type: "string" },
          password: { type: "string", minLength: 1 },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      userSessionArtifact: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "redactionRequired"],
        properties: {
          kind: { type: "string", minLength: 1 },
          path: { type: "string", minLength: 1 },
          redactionRequired: { const: true },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      userSession: {
        type: "object",
        additionalProperties: false,
        required: ["name", "user"],
        properties: {
          name: { type: "string", minLength: 1, pattern: "^[A-Za-z0-9._-]+$" },
          user: { type: "string", minLength: 1 },
          artifacts: { type: "array", items: { $ref: "#/$defs/userSessionArtifact" } },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      browserActor: {
        type: "object",
        additionalProperties: false,
        required: ["name", "userSession"],
        properties: {
          name: { type: "string", minLength: 1, pattern: "^[A-Za-z0-9._-]+$" },
          userSession: { type: "string", minLength: 1 },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      recipeProbe: {
        type: "object",
        additionalProperties: false,
        required: ["name", "step"],
        properties: {
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          step: { $ref: "#/$defs/step" },
          expectJson: { type: "boolean" },
          allowFailure: { type: "boolean" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      declaredArtifact: {
        type: "object",
        additionalProperties: false,
        required: ["name", "path"],
        properties: {
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          path: { type: "string", pattern: "^/" },
          required: { type: "boolean" },
          parseJson: { type: "boolean" },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      typedArtifact: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type", "path"],
        properties: {
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          type: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.:/-]*$" },
          path: { type: "string", pattern: "^/" },
          required: { type: "boolean" },
          contentType: { type: "string" },
          parseJson: { type: "boolean" },
          payloadSchema: {
            oneOf: [
              { type: "string" },
              { type: "object" },
            ],
          },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      siteSeed: {
        type: "object",
        additionalProperties: false,
        required: ["type", "name", "scopes"],
        properties: {
          type: { enum: ["fixture", "parent_site"] },
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          source: { type: "string", description: "Fixture file path. Not allowed for parent_site dry-run declarations." },
          format: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          deterministicIds: { $ref: "#/$defs/siteSeedDeterministicIds" },
          bootstrap: { $ref: "#/$defs/siteSeedBootstrap" },
          scopes: {
            type: "object",
            additionalProperties: false,
            properties: {
              posts: { $ref: "#/$defs/siteSeedScope" },
              terms: { $ref: "#/$defs/siteSeedScope" },
              options: { $ref: "#/$defs/siteSeedScope" },
              users: { $ref: "#/$defs/siteSeedScope" },
              media: { $ref: "#/$defs/siteSeedScope" },
              activePlugins: { type: "boolean" },
              activeTheme: { type: "boolean" },
            },
          },
        },
      },
      siteSeedDeterministicIds: {
        type: "object",
        additionalProperties: false,
        required: ["strategy", "onUnsupported"],
        properties: {
          strategy: { enum: ["platform-identifiers", "numeric"] },
          onUnsupported: { enum: ["block", "warn"] },
        },
      },
      siteSeedBootstrap: {
        type: "object",
        additionalProperties: false,
        properties: {
          multisite: {
            type: "object",
            additionalProperties: false,
            required: ["enabled"],
            properties: {
              enabled: { type: "boolean" },
              install: { enum: ["subdomain", "subdirectory"] },
              sites: {
                type: "array",
                maxItems: 25,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["domain"],
                  properties: {
                    domain: { type: "string", minLength: 1 },
                    path: { type: "string", pattern: "^/" },
                    title: { type: "string" },
                  },
                },
              },
            },
          },
          domains: {
            type: "array",
            maxItems: 25,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["domain"],
              properties: {
                domain: { type: "string", minLength: 1 },
                path: { type: "string", pattern: "^/" },
                primary: { type: "boolean" },
              },
            },
          },
        },
      },
      siteSeedScope: {
        type: "object",
        additionalProperties: false,
        properties: {
          ids: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 100 },
          slugs: { type: "array", items: { type: "string" }, maxItems: 100 },
          names: { type: "array", items: { type: "string" }, maxItems: 100 },
          postTypes: { type: "array", items: { type: "string" }, maxItems: 25 },
          taxonomies: { type: "array", items: { type: "string" }, maxItems: 25 },
          roles: { type: "array", items: { type: "string" }, maxItems: 25 },
          statuses: { type: "array", items: { type: "string" }, maxItems: 25 },
          includeFiles: { type: "boolean" },
          anonymize: { type: "boolean" },
          maxRecords: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
      stagedFile: {
        type: "object",
        additionalProperties: false,
        required: ["source", "target"],
        properties: {
          source: { type: "string" },
          target: { type: "string", pattern: "^/" },
        },
      },
      sourcePackage: {
        type: "object",
        additionalProperties: false,
        required: ["name", "source", "target"],
        properties: {
          name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          source: { type: "string" },
          target: { type: "string" },
          allow: { type: "array", items: { type: "string" } },
          deny: { type: "array", items: { type: "string" } },
          artifact: {
            oneOf: [
              { type: "boolean" },
              {
                type: "object",
                additionalProperties: false,
                properties: {
                  name: { type: "string" },
                  path: { type: "string", pattern: "^/" },
                  required: { type: "boolean" },
                },
              },
            ],
          },
          metadata: { type: "object" },
        },
      },
      step: {
        type: "object",
        additionalProperties: false,
        required: ["command"],
        allOf: [
          {
            if: {
              properties: {
                command: {
                  enum: [
                    "wordpress.collect-workload-result",
                    "wordpress.run-workload",
                    "wp-codebox.agent-fanout",
                    "wp-codebox.bounded-runtime-plan",
                    "wp-codebox.checkpoint-create",
                    "wp-codebox.checkpoint-restore",
                    "wp-codebox.checkpoint-list",
                    "wp-codebox/run-fuzz-suite",
                  ],
                },
              },
              required: ["command"],
            },
            then: { not: { required: ["continuation"] } },
          },
        ],
        properties: {
          command: commandSchema,
          args: {
            type: "array",
            items: { type: "string" },
          },
          timeoutMs: { type: "integer", minimum: 1 },
          parallelGroup: { type: "string", pattern: "^[A-Za-z0-9_-]+$" },
          resultPaths: {
            type: "array",
            maxItems: 16,
            items: { $ref: "#/$defs/resultPath" },
          },
          continuation: { $ref: "#/$defs/stepContinuation" },
          pluginInput: { $ref: "#/$defs/stepPluginInput" },
          diagnostics: { $ref: "#/$defs/commandDiagnosticsCapture" },
          metadata: { $ref: "#/$defs/metadata" },
          allowFailure: { type: "boolean" },
          advisory: { type: "boolean" },
        },
      },
      resultPath: {
        type: "object",
        additionalProperties: false,
        required: ["name", "type", "path"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          type: { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9][A-Za-z0-9_.:/-]*$" },
          path: { type: "string", minLength: 1, maxLength: 1024, pattern: "^/" },
          required: { type: "boolean" },
          maxBytes: { type: "integer", minimum: 1, maximum: 16777216 },
        },
      },
      stepPluginInput: {
        type: "object",
        additionalProperties: false,
        required: ["artifact", "packages"],
        description: "After this step succeeds, collect one declared typed JSON artifact, project it into immutable plugin package descriptors, resolve those packages on the host, and mount/activate them in the same runtime before later steps continue.",
        properties: {
          artifact: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          packages: { $ref: "#/$defs/pluginPackageProjection" },
        },
      },
      pluginPackageProjection: {
        type: "object",
        additionalProperties: false,
        required: ["items", "map"],
        description: "Deterministic JSON Pointer projection from a consumer-owned typed artifact into generic immutable plugin package descriptors. Ambient stdout and key-name matching cannot supply package inputs.",
        properties: {
          resolver: { enum: ["immutable-archive", "wordpress.org-latest-stable"] },
          items: { $ref: "#/$defs/jsonPointer" },
          map: {
            type: "object",
            additionalProperties: false,
            required: ["slug"],
            properties: {
              source: { $ref: "#/$defs/jsonPointer" },
              sha256: { $ref: "#/$defs/jsonPointer" },
              slug: { $ref: "#/$defs/jsonPointer" },
              pluginFile: { $ref: "#/$defs/jsonPointer" },
              activate: { $ref: "#/$defs/jsonPointer" },
              loadAs: { $ref: "#/$defs/jsonPointer" },
            },
          },
        },
      },
      stepContinuation: {
        type: "object",
        additionalProperties: false,
        required: ["maxIterations", "while", "inputMappings"],
        properties: {
          maxIterations: { type: "integer", minimum: 2, maximum: 1000 },
          while: {
            type: "object",
            additionalProperties: false,
            required: ["pointer", "equals"],
            properties: {
              pointer: { $ref: "#/$defs/jsonPointer" },
              equals: {},
            },
          },
          inputMappings: {
            type: "array",
            minItems: 1,
            maxItems: 64,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["from", "to"],
              properties: {
                from: { $ref: "#/$defs/jsonPointer" },
                to: {
                  type: "object",
                  additionalProperties: false,
                  required: ["arg", "pointer"],
                  properties: {
                    arg: { type: "string", minLength: 1, maxLength: 256 },
                    pointer: { $ref: "#/$defs/jsonPointer" },
                  },
                },
              },
            },
          },
        },
      },
      jsonPointer: {
        type: "string",
        maxLength: 1024,
        pattern: "^(|/(?:[^~/]|~[01])*)*$",
      },
      commandDiagnosticsCapture: {
        type: "object",
        additionalProperties: false,
        properties: {
          capture: {
            type: "array",
            items: { enum: ["wpdb-queries"] },
            uniqueItems: true,
          },
          maxItems: { type: "integer", minimum: 1, maximum: 500 },
          maxBytes: { type: "integer", minimum: 1, maximum: 524288 },
        },
      },
      fuzzRun: {
        type: "object",
        additionalProperties: false,
        required: ["schema", "cases"],
        properties: {
          schema: { const: "wp-codebox/fuzz-run/v1" },
          metadata: { type: "object" },
          cases: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: { $ref: "#/$defs/fuzzCase" },
          },
        },
      },
      fuzzCase: {
        type: "object",
        additionalProperties: false,
        required: ["case_id", "phases"],
        properties: {
          case_id: { type: "string", pattern: "^[A-Za-z0-9._-]+$" },
          input: { type: "object" },
          inputHash: {
            type: "object",
            additionalProperties: false,
            required: ["algorithm", "value"],
            properties: {
              algorithm: { type: "string" },
              value: { type: "string" },
            },
          },
          metadata: { type: "object" },
          phases: {
            type: "object",
            additionalProperties: false,
            required: ["action"],
            properties: {
              setup: { type: "array", items: { $ref: "#/$defs/step" } },
              action: { type: "array", minItems: 1, items: { $ref: "#/$defs/step" } },
              assert: { type: "array", items: { $ref: "#/$defs/step" } },
              teardown: { type: "array", items: { $ref: "#/$defs/step" } },
            },
          },
          artifacts: { type: "array", items: { $ref: "#/$defs/declaredArtifact" } },
          replay: {
            type: "object",
            additionalProperties: false,
            properties: {
              seed: { oneOf: [{ type: "string" }, { type: "number" }] },
              inputRef: { type: "string" },
              notes: { type: "string" },
              metadata: { type: "object" },
            },
          },
        },
      },
      adversarialRecipeCampaign: {
        type: "object",
        additionalProperties: false,
        required: ["schema", "id", "seed", "corpus", "caseTemplates", "mutators", "oracles"],
        properties: {
          schema: { const: "wp-codebox/adversarial-recipe-campaign/v1" },
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          seed: { type: "string", minLength: 1 },
          corpus: { type: "array", minItems: 1, maxItems: 1000, items: { $ref: "#/$defs/adversarialCorpusEntry" } },
          caseTemplates: { type: "array", minItems: 1, maxItems: 100, items: { $ref: "#/$defs/adversarialCaseTemplate" } },
          mutators: { type: "array", minItems: 1, uniqueItems: true, items: { enum: ["scalar", "structured", "binary", "sequence"] } },
          oracles: { type: "array", minItems: 1, maxItems: 32, items: { $ref: "#/$defs/adversarialOracle" } },
          matrix: { type: "array", maxItems: 16, items: { $ref: "#/$defs/adversarialMatrixDimension" } },
          concurrency: { type: "integer", minimum: 1, maximum: 128 },
          budgets: { $ref: "#/$defs/adversarialBudgets" },
          faultSchedule: { $ref: "#/$defs/transportFaultModel" },
          resetPolicy: { $ref: "#/$defs/adversarialResetPolicy" },
          requiredCapabilities: { type: "array", uniqueItems: true, items: { type: "string", minLength: 1 } },
          optionalCapabilities: { type: "array", uniqueItems: true, items: { type: "string", minLength: 1 } },
          novelty: { type: "object", additionalProperties: false, properties: { retainSignals: { type: "boolean" } } },
          shrinking: { type: "object", additionalProperties: false, properties: { enabled: { type: "boolean" } } },
          replay: { type: "object", additionalProperties: false, properties: { selection: { enum: ["findings", "all"] } } },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      adversarialCorpusEntry: {
        type: "object",
        additionalProperties: false,
        required: ["id", "actions"],
        properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          actions: { type: "array", minItems: 1, maxItems: 10000, items: { $ref: "#/$defs/adversarialAction" } },
          input: {},
          signals: { type: "array", uniqueItems: true, items: { type: "string" } },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      adversarialAction: {
        type: "object",
        additionalProperties: false,
        required: ["type"],
        properties: { type: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" }, input: {}, clock: { type: "array", minItems: 1, maxItems: 32, items: { $ref: "#/$defs/adversarialClockScheduleEntry" } }, metadata: { $ref: "#/$defs/metadata" } },
      },
      adversarialCaseTemplate: {
        type: "object",
        additionalProperties: false,
        required: ["id", "phases"],
        properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" },
          phases: {
            type: "object",
            additionalProperties: false,
            properties: {
              setup: { type: "array", items: { $ref: "#/$defs/step" } },
              action: { type: "array", items: { $ref: "#/$defs/step" } },
              assert: { type: "array", items: { $ref: "#/$defs/step" } },
              teardown: { type: "array", items: { $ref: "#/$defs/step" } },
            },
          },
        },
      },
      adversarialOracle: {
        type: "object",
        additionalProperties: false,
        required: ["id", "severity"],
        properties: { id: { const: "runtime-status" }, severity: { enum: ["low", "medium", "high", "critical"] }, description: { type: "string" }, metadata: { $ref: "#/$defs/metadata" } },
      },
      adversarialMatrixDimension: {
        type: "object",
        additionalProperties: false,
        required: ["name", "values"],
        properties: { name: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" }, values: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string" } } },
      },
      adversarialBudgets: {
        type: "object",
        additionalProperties: false,
        properties: {
          maxCases: { type: "integer", minimum: 1, maximum: 100000 },
          maxActionsPerCase: { type: "integer", minimum: 1, maximum: 10000 },
          maxInputBytes: { type: "integer", minimum: 1, maximum: 67108864 },
          maxCaseTimeMs: { type: "integer", minimum: 1, maximum: 3600000 },
          maxWallTimeMs: { type: "integer", minimum: 1, maximum: 86400000 },
          maxArtifactBytes: { type: "integer", minimum: 1, maximum: 4294967296 },
        },
      },
      adversarialResetPolicy: {
        type: "object",
        additionalProperties: false,
        required: ["mode"],
        properties: {
          mode: { enum: ["none", "checkpoint-per-case", "restore-snapshot"] },
          checkpointName: { type: "string" },
          snapshotRef: { type: "string" },
          fixtureRefs: { type: "array", items: { type: "string" } },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      adversarialClockScheduleEntry: {
        type: "object",
        additionalProperties: false,
        required: ["surface", "operation"],
        allOf: [{
          if: { properties: { operation: { enum: ["freeze", "skew"] } }, required: ["operation"] },
          then: { required: ["time"] },
        }, {
          if: { properties: { operation: { const: "advance" } }, required: ["operation"] },
          then: { required: ["milliseconds"] },
        }, {
          if: { properties: { operation: { const: "restore" } }, required: ["operation"] },
          then: { not: { anyOf: [{ required: ["time"] }, { required: ["milliseconds"] }] } },
        }],
        properties: {
          surface: { enum: ["runtime", "wordpress", "scheduler", "database"] },
          operation: { enum: ["freeze", "advance", "skew", "restore"] },
          time: { type: "integer", minimum: 0 },
          milliseconds: { type: "integer", minimum: 0 },
        },
      },
      transportFaultModel: {
        type: "object",
        additionalProperties: false,
        required: ["schema", "seed", "rules"],
        properties: {
          schema: { const: "wp-codebox/transport-fault-model/v1" },
          seed: { type: "string", minLength: 1 },
          rules: { type: "array", items: { type: "object" } },
          redactHeaders: { type: "array", items: { type: "string" } },
          metadata: { $ref: "#/$defs/metadata" },
        },
      },
      inheritanceRequest: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectors: { type: "array", items: { type: "string" } },
          settings: { type: "array", items: { type: "string" } },
        },
      },
      inheritanceResolution: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectors: { type: "array", items: { $ref: "#/$defs/inheritanceConnector" } },
          settings: { type: "array", items: { $ref: "#/$defs/inheritanceSetting" } },
        },
      },
      inheritanceConnector: {
        type: "object",
        additionalProperties: false,
        required: ["name", "status"],
        properties: {
          name: { type: "string" },
          status: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          providerPluginPaths: { type: "array", items: { type: "string" } },
          secretEnv: { type: "array", items: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" } },
          credentials: { $ref: "#/$defs/connectorCredentialEnvelope" },
        },
      },
      connectorCredentialEnvelope: {
        type: "object",
        additionalProperties: false,
        required: ["schema", "connector", "scope", "status", "secrets"],
        properties: {
          schema: { const: "wp-codebox/connector-credentials/v1" },
          connector: { type: "string" },
          scope: { const: "connector" },
          status: { enum: ["available", "missing", "denied"] },
          reason: { type: "string" },
          secrets: { type: "array", items: { $ref: "#/$defs/connectorCredentialSecret" } },
        },
      },
      connectorCredentialSecret: {
        type: "object",
        additionalProperties: false,
        required: ["name", "status"],
        properties: {
          name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]*$" },
          status: { enum: ["available", "missing", "denied"] },
          scope: { type: "string" },
          source: { type: "string" },
          reason: { type: "string" },
        },
      },
      inheritanceSetting: {
        type: "object",
        additionalProperties: false,
        required: ["name", "status"],
        properties: {
          name: { type: "string" },
          status: { type: "string" },
          scope: { type: "string" },
        },
      },
    },
  }
}

function enumValues<T extends string>(values: readonly T[] | undefined, fallback: readonly T[]): T[] {
  return [...(values && values.length > 0 ? values : fallback)]
}

function runtimeBackendSchema(runtimeBackendKinds: readonly string[] | undefined): Record<string, unknown> {
  return runtimeBackendKinds && runtimeBackendKinds.length > 0
    ? { enum: [...runtimeBackendKinds] }
    : { type: "string" }
}
