import type { EntityManager } from '@mikro-orm/postgresql'

/**
 * DI registration key for the cross-module AI chat attachment reference lookup
 * consumed by the `attachments` operational retention pruner.
 */
export const AI_CHAT_ATTACHMENT_REFERENCES_DI_KEY = 'aiChatAttachmentReferences'

const REFERENCE_CHECK_CHUNK_SIZE = 500

/**
 * Cross-module contract exposed by `ai_assistant` under DI key
 * `aiChatAttachmentReferences`.
 *
 * Returns the subset of `ids` that are NOT referenced by any row in
 * `ai_chat_messages.attachment_ids` or `ai_pending_actions.attachment_ids`.
 * Soft-deleted message rows that have not yet been hard-deleted by retention
 * still count as references so an upload is never released while a restorable
 * transcript or pending action still points to it.
 */
export interface AiChatAttachmentReferencesService {
  filterUnreferenced(ids: readonly string[]): Promise<string[]>
}

function normalizeCandidateIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  return normalized
}

export function createAiChatAttachmentReferencesService(
  emOrResolver: EntityManager | (() => EntityManager),
): AiChatAttachmentReferencesService {
  const getEm = (): EntityManager => {
    const resolved = typeof emOrResolver === 'function' ? emOrResolver() : emOrResolver
    return typeof resolved.fork === 'function' ? resolved.fork() : resolved
  }

  return {
    async filterUnreferenced(ids: readonly string[]): Promise<string[]> {
      const candidates = normalizeCandidateIds(ids)
      if (candidates.length === 0) return []

      const em = getEm()
      const referenced = new Set<string>()

      for (let offset = 0; offset < candidates.length; offset += REFERENCE_CHECK_CHUNK_SIZE) {
        const chunk = candidates.slice(offset, offset + REFERENCE_CHECK_CHUNK_SIZE)
        const rows = await em.execute<Array<{ attachment_id?: string | null }>>(
          `with candidates as (
             select value as attachment_id
             from jsonb_array_elements_text(?::jsonb) as t(value)
           )
           select distinct c.attachment_id
           from candidates as c
           where exists (
             select 1
             from ai_chat_messages as m
             where m.attachment_ids is not null
               and m.attachment_ids <> '[]'::jsonb
               and jsonb_typeof(m.attachment_ids) = 'array'
               and m.attachment_ids @> jsonb_build_array(c.attachment_id)
           )
           or exists (
             select 1
             from ai_pending_actions as a
             where a.attachment_ids is not null
               and a.attachment_ids <> '[]'::jsonb
               and jsonb_typeof(a.attachment_ids) = 'array'
               and a.attachment_ids @> jsonb_build_array(c.attachment_id)
           )`,
          [JSON.stringify(chunk)],
          'all',
        )

        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (typeof row?.attachment_id === 'string' && row.attachment_id.length > 0) {
              referenced.add(row.attachment_id)
            }
          }
        }
      }

      return candidates.filter((id) => !referenced.has(id))
    },
  }
}
