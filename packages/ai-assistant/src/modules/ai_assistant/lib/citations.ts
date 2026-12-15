import {
  emitCitations as emitSharedCitations,
  type AiCitation,
  type EmitCitationsOptions,
} from '@open-mercato/shared/lib/ai/citations'
import type { McpToolContext } from './types'

export {
  AI_CITATIONS_COMPONENT_ID,
  AI_CITATIONS_MAX_PER_CALL,
  AI_RUN_CITATIONS_MAX,
  aiCitationSchema,
  collectRunCitations,
  isSafeHref,
  normalizeCitations,
  type AiCitation,
  type AiCitationsPartPayload,
  type EmitCitationsOptions,
} from '@open-mercato/shared/lib/ai/citations'

export function emitCitations(
  ctx: Pick<McpToolContext, 'uiParts'> | null | undefined,
  citations: readonly unknown[],
  options: EmitCitationsOptions = {},
): AiCitation[] {
  return emitSharedCitations(ctx, citations, options)
}
