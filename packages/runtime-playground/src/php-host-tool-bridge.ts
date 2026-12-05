import { HostToolRegistry, createHostToolRegistry, createHostToolTransportError, executeHostTool, type HostToolDefinition, type JsonValue, type RuntimeCreateSpec } from "@automattic/wp-codebox-core"

/**
 * Sandbox PHP -> host tool calls carried over Playground's post_message_to_js.
 *
 * Only host tools that opt in with `runtime.php_bridge === true` are reachable;
 * every other registered host tool stays a recipe-only command.
 */
export const PHP_HOST_TOOL_CALL_SCHEMA = "wp-codebox/php-host-tool-call/v1" as const
const PHP_HOST_TOOL_CALL_MAX_BYTES = 64 * 1024

export interface PhpHostToolCallMessage {
  schema: typeof PHP_HOST_TOOL_CALL_SCHEMA
  tool: string
  input: JsonValue
}

export function parsePhpHostToolCallMessage(data: string): PhpHostToolCallMessage | undefined {
  if (Buffer.byteLength(data) > PHP_HOST_TOOL_CALL_MAX_BYTES) return undefined
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return undefined
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const message = value as Partial<PhpHostToolCallMessage>
  if (message.schema !== PHP_HOST_TOOL_CALL_SCHEMA || typeof message.tool !== "string" || message.tool.length < 1 || message.tool.length > 128) return undefined
  return { schema: PHP_HOST_TOOL_CALL_SCHEMA, tool: message.tool, input: message.input === undefined ? {} : message.input }
}

export function phpBridgeHostTools(runtimeSpec: Pick<RuntimeCreateSpec, "hostTools">): HostToolRegistry | undefined {
  const hostTools = runtimeSpec.hostTools
  if (hostTools instanceof HostToolRegistry) return hostTools
  if (Array.isArray(hostTools) && hostTools.length > 0) return createHostToolRegistry(hostTools as HostToolDefinition[])
  return undefined
}

export async function executePhpHostToolCall(message: PhpHostToolCallMessage, registry: HostToolRegistry | undefined): Promise<JsonValue> {
  const startedAt = new Date().toISOString()
  const definition = registry?.get(message.tool)
  if (!definition || definition.runtime?.php_bridge !== true) {
    return createHostToolTransportError(message.tool, "php-host-tool-call", startedAt, "host-tool-unavailable", "This host tool is not available to sandbox PHP.") as unknown as JsonValue
  }
  return await executeHostTool(definition, message.input, { tool: definition.name, policyCommand: "php-host-tool-call" }) as unknown as JsonValue
}
