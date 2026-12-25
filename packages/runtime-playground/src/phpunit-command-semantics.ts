import type { RuntimeCreateSpec } from "@automattic/wp-codebox-core"
import { argValue, booleanArg } from "./command-args.js"

export type PhpunitComponentType = "plugin" | "theme"

export function phpunitComponentType(args: string[]): PhpunitComponentType {
  const type = argValue(args, "component-type")?.trim() || "plugin"
  if (type !== "plugin" && type !== "theme") {
    throw new Error(`wordpress.phpunit does not support component-type=${type}; supported types are plugin and theme`)
  }
  return type
}

export function phpunitComponentRoot(type: PhpunitComponentType, slug: string): string {
  return `/wordpress/wp-content/${type === "theme" ? "themes" : "plugins"}/${slug}`
}

export interface PhpunitExecutionSemantics {
  bootstrapMode: string
  databaseType: "sqlite" | "mysql" | "mdi-native"
  externalDatabase: boolean
  multisite: boolean
}

export function phpunitExecutionSemantics(args: string[], runtimeSpec: Pick<RuntimeCreateSpec, "environment" | "runtimeEnv">): PhpunitExecutionSemantics {
  const bootstrapMode = argValue(args, "bootstrap-mode")?.trim() || "managed"
  const declaredDatabaseType = argValue(args, "database-type")?.trim()
  if (declaredDatabaseType && declaredDatabaseType !== "sqlite" && declaredDatabaseType !== "mysql" && declaredDatabaseType !== "mdi-native") {
    throw new Error(`wordpress.phpunit does not support database-type=${declaredDatabaseType}; supported backends are sqlite, mysql, and mdi-native`)
  }
  const externalDatabase = runtimeSpec.environment?.databaseSetup === "external"
  const databaseType: "sqlite" | "mysql" | "mdi-native" = declaredDatabaseType === "mysql" || declaredDatabaseType === "sqlite" || declaredDatabaseType === "mdi-native"
    ? declaredDatabaseType
    : externalDatabase && runtimeSpec.runtimeEnv?.DB_HOST ? "mysql" : "sqlite"

  return { bootstrapMode, databaseType, externalDatabase, multisite: booleanArg(args, "multisite") }
}

export function requiresManagedMultisitePreinstall(args: string[], runtimeSpec: Pick<RuntimeCreateSpec, "environment" | "runtimeEnv">): boolean {
  const semantics = phpunitExecutionSemantics(args, runtimeSpec)
  return semantics.bootstrapMode === "managed" && semantics.multisite && (
    (semantics.databaseType === "mysql" && semantics.externalDatabase)
    || semantics.databaseType === "mdi-native"
  )
}

/**
 * Whether wordpress.phpunit runs wp-phpunit's install.php in a separate request
 * before the PHPUnit request. Project mode always does, because core's bootstrap
 * would shell out to install.php and Playground cannot spawn that process. A theme
 * under test does too: core only loads the active theme when it is not installing.
 */
export function requiresSeparatePhpunitTestInstall(args: string[], runtimeSpec: Pick<RuntimeCreateSpec, "environment" | "runtimeEnv">): boolean {
  return phpunitExecutionSemantics(args, runtimeSpec).bootstrapMode === "project"
    || phpunitComponentType(args) === "theme"
    || requiresManagedMultisitePreinstall(args, runtimeSpec)
}
