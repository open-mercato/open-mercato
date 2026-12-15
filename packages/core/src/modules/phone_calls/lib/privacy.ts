import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  normalizePrivacyIdentifierValue,
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportFileRef,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { PhoneCall, PhoneCallParticipant, PhoneCallTranscriptVersion } from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

function normalizePhoneDigits(value: string | null | undefined): string {
  if (!value) return ''
  return value.replace(/\D/g, '')
}

function extractPersonIdsFromMetadata(metadata: Record<string, unknown> | null | undefined): string[] {
  if (!metadata || typeof metadata !== 'object') return []
  const ids: string[] = []
  for (const key of ['personId', 'person_id', 'customerEntityId', 'customer_entity_id', 'entityId', 'contactId']) {
    const val = metadata[key]
    if (typeof val === 'string' && UUID_RE.test(val)) {
      ids.push(val)
    }
  }
  return ids
}

function participantMatches(
  participant: PhoneCallParticipant,
  personIds: ReadonlySet<string>,
  emailSet: ReadonlySet<string>,
  phoneNormalizedSet: ReadonlySet<string>,
  phoneDigitsSet: ReadonlySet<string>,
  opts?: PrivacyFindSubjectsOptions,
): boolean {
  if (personIds.size > 0) {
    for (const id of extractPersonIdsFromMetadata(participant.metadata)) {
      if (personIds.has(id)) return true
    }
  }
  if (emailSet.size > 0 && participant.email) {
    if (looksLikeEncryptedPayload(participant.email)) {
      opts?.markScanIncomplete?.()
    } else if (emailSet.has(participant.email.trim().toLowerCase())) {
      return true
    }
  }
  if ((phoneNormalizedSet.size > 0 || phoneDigitsSet.size > 0) && participant.phoneNumber) {
    if (looksLikeEncryptedPayload(participant.phoneNumber)) {
      opts?.markScanIncomplete?.()
    } else {
      const normalized = normalizePrivacyIdentifierValue(participant.phoneNumber, 'phone_e164')
      if (normalized && phoneNormalizedSet.has(normalized)) return true
      const digits = normalizePhoneDigits(participant.phoneNumber)
      if (digits.length >= 6 && phoneDigitsSet.has(digits)) return true
    }
  }
  return false
}

type ResolvedPhoneCallRecords = {
  calls: PhoneCall[]
  participants: PhoneCallParticipant[]
  matchedParticipantIds: Set<string>
}

export function createPhoneCallsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
    opts?: PrivacyFindSubjectsOptions,
    lockForDelete = false,
  ): Promise<ResolvedPhoneCallRecords> => {
    if (!request.scope.tenantId) return { calls: [], participants: [], matchedParticipantIds: new Set() }

    const personIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'person_id').filter((id) => UUID_RE.test(id)),
    )
    if (request.subject?.kind === 'customers:person' && UUID_RE.test(request.subject.id)) {
      personIds.add(request.subject.id)
    }
    const emailSet = new Set(
      getLookupValuesByKind(request.lookup, 'email').map((e) => e.trim().toLowerCase()).filter(Boolean),
    )
    const phones = getLookupValuesByKind(request.lookup, 'phone')
    const phoneNormalizedSet = new Set(phones.map((p) => normalizePrivacyIdentifierValue(p, 'phone_e164')).filter(Boolean))
    const phoneDigitsSet = new Set(phones.map((p) => normalizePhoneDigits(p)).filter((d) => d.length >= 6))

    if (personIds.size === 0 && emailSet.size === 0 && phoneNormalizedSet.size === 0 && phoneDigitsSet.size === 0) {
      return { calls: [], participants: [], matchedParticipantIds: new Set() }
    }

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

    const matchedCallIds = new Set<string>()
    const matchedParticipantIds = new Set<string>()
    const markScanIncomplete = opts?.markScanIncomplete ?? (() => {
      throw new Error('[internal] Phone call privacy scan did not complete')
    })
    let lastId: string | null = null

    for (;;) {
      if (Date.now() >= deadline) {
        markScanIncomplete()
        break
      }
      const batch: PhoneCallParticipant[] = await findWithDecryption(
        targetEm,
        PhoneCallParticipant,
        { ...base, ...(lastId ? { id: { $gt: lastId } } : {}) },
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break
      for (const participant of batch) {
        lastId = participant.id
        if (participantMatches(participant, personIds, emailSet, phoneNormalizedSet, phoneDigitsSet, { markScanIncomplete })) {
          matchedCallIds.add(participant.phoneCallId)
          matchedParticipantIds.add(participant.id)
        }
      }
      if (batch.length < SCAN_BATCH_SIZE) break
    }

    if (matchedCallIds.size === 0) {
      return { calls: [], participants: [], matchedParticipantIds: new Set() }
    }

    const callIdList = Array.from(matchedCallIds)
    const lock = lockForDelete ? { lockMode: LockMode.PESSIMISTIC_WRITE as const, refresh: true } : undefined
    const calls = await findWithDecryption(targetEm, PhoneCall, { ...base, id: { $in: callIdList } }, lock, decryptScope)
    const allParticipants = await findWithDecryption(
      targetEm, PhoneCallParticipant, { ...base, phoneCallId: { $in: callIdList } }, lock, decryptScope,
    )
    if (lockForDelete) {
      matchedParticipantIds.clear()
      for (const participant of allParticipants) {
        if (participantMatches(participant, personIds, emailSet, phoneNormalizedSet, phoneDigitsSet, { markScanIncomplete })) {
          matchedParticipantIds.add(participant.id)
        }
      }
    }

    return { calls, participants: allParticipants, matchedParticipantIds }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const records = await resolveRecords(em, { scope, lookup }, opts)
      const found = new Map<string, PrivacySubject>()
      for (const participant of records.participants) {
        for (const id of extractPersonIdsFromMetadata(participant.metadata)) {
          found.set(id, { kind: 'customers:person', id })
        }
      }
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const fileCount = records.calls.filter((call) => Boolean(call.recordingAttachmentId)).length
      const sections = [
        ...(records.calls.length > 0 ? [{ key: 'phone_calls', records: records.calls.length }] : []),
        ...(records.participants.length > 0 ? [{ key: 'phone_call_participants', records: records.participants.length }] : []),
      ]
      return { sections, files: fileCount }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []
      const files: PrivacyExportFileRef[] = []

      if (records.calls.length > 0) {
        sections.push({
          key: 'phone_calls',
          records: records.calls.map((call) => {
            if (call.recordingAttachmentId) {
              files.push({
                attachmentId: call.recordingAttachmentId,
                fileName: `call-recording-${call.id}`,
              })
            }
            return {
              id: call.id,
              providerKey: call.providerKey,
              externalCallId: call.externalCallId,
              direction: call.direction,
              status: call.status,
              startedAt: toIso(call.startedAt),
              answeredAt: toIso(call.answeredAt),
              endedAt: toIso(call.endedAt),
              durationSeconds: call.durationSeconds ?? null,
              recordingUrl: call.recordingUrl ?? null,
              recordingAttachmentId: call.recordingAttachmentId ?? null,
            }
          }),
        })
      }

      if (records.participants.length > 0) {
        sections.push({
          key: 'phone_call_participants',
          records: records.participants.map((p) => ({
            id: p.id,
            phoneCallId: p.phoneCallId,
            role: p.role,
            phoneNumber: p.phoneNumber ?? null,
            displayName: p.displayName ?? null,
            email: p.email ?? null,
          })),
        })
      }

      return { sections, files: files.length > 0 ? files : undefined }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const hardDelete = resolveEffectiveEraseMode(opts, 'anonymize') === 'hard_delete'
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request, undefined, hardDelete && !opts.dryRun)
        const sharedIds = new Set(records.participants
          .filter((participant) => !records.matchedParticipantIds.has(participant.id))
          .map((participant) => participant.phoneCallId))
        const matchedCallIds = new Set(records.participants
          .filter((participant) => records.matchedParticipantIds.has(participant.id))
          .map((participant) => participant.phoneCallId))
        const matchedCalls = records.calls.filter((call) => matchedCallIds.has(call.id))
        const eligibleCalls = matchedCalls.filter((call) => !sharedIds.has(call.id))
        const sharedCount = matchedCalls.length - eligibleCalls.length
        const strictBlocked = hardDelete && !opts.fallbackToAnonymize && sharedCount > 0
        const calls = strictBlocked ? [] : eligibleCalls
        const callIds = new Set(calls.map((call) => call.id))
        const participants = records.participants.filter((participant) => callIds.has(participant.phoneCallId))
        const retained: PrivacyEraseResult['retained'] = sharedCount ? [{
          table: 'phone_calls',
          count: sharedCount,
          reason: 'other_party',
          retainedUntil: null,
          subject: request.subject,
          requiresRootRef: request.subject,
        }] : []
        const blockers: NonNullable<PrivacyEraseResult['blockers']> = strictBlocked ? [{
          table: 'phone_calls',
          count: sharedCount,
          reason: 'other_party',
          canFallbackAnonymize: true,
          subject: request.subject,
          requiresRootRef: request.subject,
        }] : []

        const filesToDelete = Array.from(new Set(calls
          .map((call) => call.recordingAttachmentId)
          .filter((id): id is string => Boolean(id))))
        const touched: PrivacyRecordRef[] = [
          ...calls.map((call) => ({
            entityType: 'phone_calls:phone_call', recordId: call.id, organizationId: call.organizationId,
          })),
          ...participants.map((participant) => ({
            entityType: 'phone_calls:phone_call_participant',
            recordId: participant.id,
            organizationId: participant.organizationId,
          })),
        ]

        const transcripts = callIds.size > 0
          ? await ownerEm.find(
              PhoneCallTranscriptVersion,
              { ...scopeWhere(request.scope), phoneCallId: { $in: Array.from(callIds) } },
              { fields: ['id', 'organizationId'] },
            )
          : []
        const transcriptRefs: PrivacyRecordRef[] = transcripts.map((transcript) => ({
          entityType: 'phone_calls:phone_call_transcript_version',
          recordId: transcript.id,
          organizationId: transcript.organizationId,
        }))

        const action: PrivacyEraseTableBreakdown['action'] = hardDelete ? 'delete' : 'anonymize'
        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...retained.map(({ table, count, reason }) => ({ table, action: 'retain' as const, count, reason })),
          ...blockers.map(({ table, count, reason }) => ({ table, action: 'blocked' as const, count, reason })),
        ]

        if (calls.length > 0) tableBreakdown.push({ table: 'phone_calls', action, count: calls.length })
        if (participants.length > 0) {
          tableBreakdown.push({ table: 'phone_call_participants', action, count: participants.length })
        }
        if (transcripts.length > 0) {
          tableBreakdown.push({ table: 'phone_call_transcript_versions', action: 'delete', count: transcripts.length })
        }

        if (!opts.dryRun && transcripts.length > 0) {
          await ownerEm.nativeDelete(PhoneCallTranscriptVersion, {
            ...scopeWhere(request.scope),
            id: { $in: transcripts.map((transcript) => transcript.id) },
          })
        }

        if (!opts.dryRun && calls.length > 0) {
          if (hardDelete) {
            await ownerEm.nativeDelete(PhoneCall, {
              ...scopeWhere(request.scope),
              id: { $in: Array.from(callIds) },
            })
          } else {
            for (const participant of participants) {
              participant.phoneNumber = null
              participant.displayName = null
              participant.email = null
              participant.providerParticipantId = null
              participant.metadata = null
            }
            for (const call of calls) {
              call.rawSnapshot = null
              call.providerFacts = null
              call.recordingUrl = null
              call.recordingAttachmentId = null
              call.activeTranscriptVersionId = null
              call.activeSummaryVersionId = null
            }
            await ownerEm.flush()
          }
        }

        return {
          deleted: (hardDelete ? touched.length : 0) + transcriptRefs.length,
          anonymized: hardDelete ? 0 : touched.length,
          retained,
          touched: [...touched, ...transcriptRefs],
          filesToDelete,
          deletedRefs: hardDelete ? [...touched, ...transcriptRefs] : transcriptRefs,
          anonymizedRefs: hardDelete ? [] : touched,
          blockers,
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return !opts.dryRun && hardDelete ? em.transactional(runErase) : runErase(em)
    },
  }
}
