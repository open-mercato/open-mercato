import {
  emitCitations as emitSharedCitations,
  type AiCitation,
  type EmitCitationsOptions,
} from '@open-mercato/shared/lib/ai/citations'
import type { McpToolContext } from './types'

export {
  AI_CITATIONS_COMPONENT_ID,
  AI_CITATIONS_MAX_PER_CALL,
  AI_CITATION_CANDIDATES_MAX_PER_CALL,
  AI_RUN_CITATIONS_MAX,
  aiCitationSchema,
  aiCitationCandidateSchema,
  citationIdentityKey,
  collectRunCitations,
  isSafeHref,
  normalizeCitations,
  normalizeCitationCandidates,
  toRecordCitation,
  type AiCitation,
  type AiCitationCandidate,
  type AiCitationCandidateCollector,
  type AiCitationDeclarationResult,
  type AiCitationsPartPayload,
  type AiRunCitation,
  type EmitCitationsOptions,
  type ToRecordCitationInput,
} from '@open-mercato/shared/lib/ai/citations'

export function emitCitations(
  ctx: Pick<McpToolContext, 'uiParts' | 'citationCandidates'> | null | undefined,
  citations: readonly unknown[],
  options: EmitCitationsOptions = {},
): AiCitation[] {
  return emitSharedCitations(ctx, citations, options)
}
