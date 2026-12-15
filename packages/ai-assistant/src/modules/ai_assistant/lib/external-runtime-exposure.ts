import type { AiToolDefinition, McpToolDefinition } from './types'

export const EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS = 3000
export const EXTERNAL_RUNTIME_MAX_TIMEOUT_MS = 30000

export type ExternalRuntimeHiddenReason =
  | 'not_opted_in'
  | 'agent_tool'
  | 'missing_subject_declaration'
  | 'ambiguous_subject_declaration'

export function readExternalSubjectArg(tool: McpToolDefinition): string | null {
  const subjectArg = (tool as AiToolDefinition).external?.subjectArg
  return typeof subjectArg === 'string' && subjectArg.trim().length > 0 ? subjectArg : null
}

export function resolveExternalRuntimeHiddenReason(tool: McpToolDefinition): ExternalRuntimeHiddenReason | null {
  const aiTool = tool as AiToolDefinition
  if (aiTool.external?.expose !== true) return 'not_opted_in'
  if (aiTool.agentRef) return 'agent_tool'
  const hasSubjectArg = readExternalSubjectArg(tool) !== null
  const isSubjectFree = aiTool.external.subjectFree === true
  if (hasSubjectArg && isSubjectFree) return 'ambiguous_subject_declaration'
  if (!hasSubjectArg && !isSubjectFree) return 'missing_subject_declaration'
  return null
}

export function isExternalRuntimeExposed(tool: McpToolDefinition): boolean {
  return resolveExternalRuntimeHiddenReason(tool) === null
}

export function resolveExternalRuntimeTimeoutMs(tool: McpToolDefinition): number {
  const timeoutMs = (tool as AiToolDefinition).external?.timeoutMs
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS
  }
  return Math.min(Math.round(timeoutMs), EXTERNAL_RUNTIME_MAX_TIMEOUT_MS)
}
