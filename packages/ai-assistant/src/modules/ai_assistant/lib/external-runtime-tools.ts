import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AiToolDefinition, McpToolDefinition } from './types'
import { hasRequiredFeatures } from './auth'
import { getToolRegistry } from './tool-registry'
import { loadAllModuleTools } from './tool-loader'
import {
  isExternalRuntimeExposed,
  readExternalSubjectArg,
  resolveExternalRuntimeTimeoutMs,
} from './external-runtime-exposure'
import { isToolStaticallyDestructive } from './mcp-tool-policies'

const logger = createLogger('ai_assistant').child({ component: 'external-runtime-tools' })

export type ExternalRuntimeToolDescriptor = {
  name: string
  displayName: string
  description: string
  isMutation: boolean
  mutationAllowed: boolean
  requiredFeatures: string[]
  timeoutMs: number
  subjectArg: string | null
  inputJsonSchema: Record<string, unknown>
  mcp?: AiToolDefinition['mcp']
}

export type ExternalRuntimeToolFilter = {
  userFeatures?: string[]
  isSuperAdmin?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function buildExternalRuntimeInputJsonSchema(
  tool: McpToolDefinition,
  subjectArg: string | null,
): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(tool.inputSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
  if (subjectArg === null) return jsonSchema
  const properties = isRecord(jsonSchema.properties) ? { ...jsonSchema.properties } : null
  if (properties) {
    delete properties[subjectArg]
    jsonSchema.properties = properties
  }
  if (Array.isArray(jsonSchema.required)) {
    jsonSchema.required = jsonSchema.required.filter((key) => key !== subjectArg)
  }
  return jsonSchema
}

export function toExternalRuntimeToolDescriptor(tool: McpToolDefinition): ExternalRuntimeToolDescriptor {
  const aiTool = tool as AiToolDefinition
  const subjectArg = readExternalSubjectArg(tool)
  const isMutation = aiTool.isMutation === true
  const externalDescription = aiTool.external?.description?.trim()
  return {
    name: tool.name,
    displayName: aiTool.displayName ?? tool.name,
    description: externalDescription ? externalDescription : tool.description,
    isMutation,
    mutationAllowed:
      isMutation &&
      aiTool.external?.allowMutation === true &&
      !isToolStaticallyDestructive(aiTool),
    requiredFeatures: [...(tool.requiredFeatures ?? [])],
    timeoutMs: resolveExternalRuntimeTimeoutMs(tool),
    subjectArg,
    inputJsonSchema: buildExternalRuntimeInputJsonSchema(tool, subjectArg),
    ...(aiTool.mcp ? { mcp: aiTool.mcp } : {}),
  }
}

/**
 * Lists the tools callable on the `external-runtime` channel. With a filter,
 * drops tools whose `requiredFeatures` the principal lacks (wildcard-aware).
 */
export async function listExternalRuntimeTools(
  filter?: ExternalRuntimeToolFilter,
): Promise<ExternalRuntimeToolDescriptor[]> {
  await loadAllModuleTools()
  const descriptors: ExternalRuntimeToolDescriptor[] = []
  for (const tool of getToolRegistry().getTools().values()) {
    if (!isExternalRuntimeExposed(tool)) continue
    if (
      filter &&
      !hasRequiredFeatures(tool.requiredFeatures, filter.userFeatures ?? [], filter.isSuperAdmin === true)
    ) {
      continue
    }
    try {
      descriptors.push(toExternalRuntimeToolDescriptor(tool))
    } catch (error) {
      logger.warn('Skipping external-runtime tool: input schema conversion failed', { toolName: tool.name, err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'ai_assistant',
        code: 'ai_assistant.external_runtime_tool_schema_failed',
        attributes: { toolName: tool.name },
      })
    }
  }
  return descriptors.sort((left, right) => left.name.localeCompare(right.name))
}
