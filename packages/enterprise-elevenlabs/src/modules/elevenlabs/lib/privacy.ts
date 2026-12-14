import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { ElevenLabsConversation } from '../data/entities'
import { ELEVENLABS_ENTITY_IDS } from './constants'
import { isActiveConversationStatus } from './conversation-settings'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TABLE = 'elevenlabs_conversations'
const SECTION = 'elevenlabs_conversations'

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null
}

function scopeWhere(scope: PrivacyScope): { tenantId: string; organizationId?: string } {
  return scope.organizationId ? { tenantId: scope.tenantId, organizationId: scope.organizationId } : { tenantId: scope.tenantId }
}

/** Conversations name their subject by id only; the subject is a customer person (`customers:person`). */
export function resolveSubjectIds(request: PrivacyRequest): string[] {
  const ids = new Set(getLookupValuesByKind(request.lookup, 'person_id').filter((id) => UUID_RE.test(id)))
  if (request.subject?.kind === 'customers:person' && UUID_RE.test(request.subject.id)) ids.add(request.subject.id)
  return [...ids]
}

async function loadConversations(em: EntityManager, request: PrivacyRequest): Promise<ElevenLabsConversation[]> {
  const subjectIds = resolveSubjectIds(request)
  if (!request.scope.tenantId || subjectIds.length === 0) return []
  return findWithDecryption(
    em,
    ElevenLabsConversation,
    { ...scopeWhere(request.scope), subjectId: { $in: subjectIds } },
    { orderBy: { createdAt: 'asc' } },
    { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId ?? null },
  )
}

function isActive(conversation: ElevenLabsConversation): boolean {
  return isActiveConversationStatus(conversation.status)
}

/**
 * Privacy handler for `elevenlabs_conversations` (`elevenLabsConversationsPrivacyHandler`). Export returns
 * the conversation ledger including the decrypted context (names, variables passed into the call).
 * Erasure anonymizes by default (context, subject link and error cleared; status/outcome kept as
 * non-personal operational facts) or hard-deletes. A conversation still in progress is retained
 * (`open_case`) because the live call and its tools read the stored context. The call record and
 * transcript are erased by the `phone_calls` handlers (participants carry the subject's `personId`).
 */
export function createElevenLabsConversationsPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const rows = await loadConversations(em.fork(), request)
      return { sections: rows.length > 0 ? [{ key: SECTION, records: rows.length }] : [], files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const rows = await loadConversations(em.fork(), request)
      return {
        sections: rows.length > 0
          ? [{
              key: SECTION,
              records: rows.map((row) => ({
                id: row.id,
                bindingId: row.bindingId,
                channel: row.channel,
                status: row.status,
                outcome: row.outcome ?? null,
                subjectEntityType: row.subjectEntityType ?? null,
                subjectId: row.subjectId ?? null,
                context: row.context ?? null,
                phoneCallId: row.phoneCallId ?? null,
                agentRunId: row.agentRunId ?? null,
                requestedAt: toIso(row.requestedAt),
                answeredAt: toIso(row.answeredAt),
                endedAt: toIso(row.endedAt),
              })),
            }]
          : [],
      }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const hardDelete = resolveEffectiveEraseMode(opts, 'anonymize') === 'hard_delete'
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const rows = await loadConversations(ownerEm, request)
        const active = rows.filter(isActive)
        const eligible = rows.filter((row) => !isActive(row))
        const refs: PrivacyRecordRef[] = eligible.map((row) => ({
          entityType: ELEVENLABS_ENTITY_IDS.conversation,
          recordId: row.id,
          organizationId: row.organizationId,
        }))
        const retained: PrivacyEraseResult['retained'] = active.length > 0
          ? [{ table: TABLE, count: active.length, reason: 'open_case', retainedUntil: null, subject: request.subject }]
          : []
        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(active.length > 0 ? [{ table: TABLE, action: 'retain' as const, count: active.length, reason: 'open_case' as const }] : []),
          ...(eligible.length > 0 ? [{ table: TABLE, action: hardDelete ? 'delete' as const : 'anonymize' as const, count: eligible.length }] : []),
        ]
        if (!opts.dryRun && eligible.length > 0) {
          if (hardDelete) {
            await ownerEm.nativeDelete(ElevenLabsConversation, {
              ...scopeWhere(request.scope),
              id: { $in: eligible.map((row) => row.id) },
            })
          } else {
            for (const row of eligible) {
              row.context = null
              row.subjectId = null
              row.subjectEntityType = null
              row.lastError = null
              row.updatedAt = new Date()
            }
            await ownerEm.flush()
          }
        }
        return {
          deleted: hardDelete ? refs.length : 0,
          anonymized: hardDelete ? 0 : refs.length,
          retained,
          touched: refs,
          filesToDelete: [],
          deletedRefs: hardDelete ? refs : [],
          anonymizedRefs: hardDelete ? [] : refs,
          blockers: [],
          tableBreakdown,
        }
      }
      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return !opts.dryRun && hardDelete ? em.fork().transactional(runErase) : runErase(em.fork())
    },
  }
}
