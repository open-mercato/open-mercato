import type { AiToolDefinition } from './types'

export const CITE_SOURCES_TOOL_NAME = 'meta.cite_sources'
export const CITE_SOURCES_TOOL_NAME_SDK = 'meta__cite_sources'
export const CITING_TOOL_TAG = 'citations'

export const CITATION_RUNTIME_PROMPT_SECTION = [
  'ANSWER SOURCES',
  `Records you read are offered to the operator as sources. After deciding which records your answer presents, call \`${CITE_SOURCES_TOOL_NAME}\` once with their ids, in the order you mention them, in the same step as your final answer. Accepted sources appear under the answer automatically. Avoid inline citation numbers, links and raw ids. Do not cite records you did not read in this turn.`,
].join('\n')

export function isCiteSourcesToolName(toolName: unknown): boolean {
  return toolName === CITE_SOURCES_TOOL_NAME || toolName === CITE_SOURCES_TOOL_NAME_SDK
}

export function isCitingTool(tool: Pick<AiToolDefinition, 'tags'> | null | undefined): boolean {
  return Array.isArray(tool?.tags) && tool.tags.includes(CITING_TOOL_TAG)
}

type StopStepLike = {
  text?: unknown
  toolCalls?: ReadonlyArray<{ toolName?: unknown }>
}

/**
 * Stops the loop when the last step carries the final answer text and its
 * only tool calls declare sources, so the declaration costs no extra model
 * round trip.
 */
export function citationDeclarationStopCondition({ steps }: { steps: ReadonlyArray<StopStepLike> }): boolean {
  const last = steps[steps.length - 1]
  if (!last) return false
  const text = typeof last.text === 'string' ? last.text.trim() : ''
  if (!text) return false
  const calls = last.toolCalls ?? []
  return calls.length > 0 && calls.every((call) => isCiteSourcesToolName(call.toolName))
}
