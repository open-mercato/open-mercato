import type { AiToolDefinition } from './tool-types'

export function defineAiTool<TInput = unknown, TOutput = unknown>(
  tool: AiToolDefinition<TInput, TOutput>,
): AiToolDefinition<TInput, TOutput> {
  return tool
}
