import { createRequire } from "node:module"
import type { Ajv2020, Options } from "ajv/dist/2020.js"

type Ajv2020Module = typeof import("ajv/dist/2020.js")

let ajv2020Constructor: typeof Ajv2020 | undefined

/**
 * Creates an Ajv 2020 instance, loading ajv on first use.
 *
 * ajv is CommonJS and takes ~100ms to load, so importing it statically would
 * make every consumer of the core barrel (including fast CLI paths such as
 * `wp-codebox version` or `browser-session act`) pay for it before any schema
 * is ever validated.
 */
export function createAjv2020(options: Options): Ajv2020 {
  ajv2020Constructor ??= (createRequire(import.meta.url)("ajv/dist/2020.js") as Ajv2020Module).Ajv2020
  return new ajv2020Constructor(options)
}
