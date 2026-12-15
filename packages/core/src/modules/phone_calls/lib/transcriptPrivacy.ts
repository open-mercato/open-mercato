import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRequest,
  type PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { PhoneCallParticipant, PhoneCallTranscriptVersion } from '../data/entities'


function normalizeEmail(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function normalizePhoneDigits(value: string | null | undefined): string {
  return typeof value === 'string' ? value.replace(/\D/g, '') : ''
}

function scopeWhere(scope: PrivacyScope) {
  return scope.organizationId
    ? { tenantId: scope.tenantId, organizationId: scope.organizationId }
    : { tenantId: scope.tenantId }
}

export async function findCallIdsForLookup(em: EntityManager, scope: PrivacyScope, lookup: PrivacyLookup): Promise<string[]> {
  const emails = new Set(getLookupValuesByKind(lookup, 'email').map(normalizeEmail).filter((value) => value.length > 0))
  const phones = new Set(getLookupValuesByKind(lookup, 'phone').map(normalizePhoneDigits).filter((value) => value.length >= 4))
  if (emails.size === 0 && phones.size === 0) return []
  const participants = await findWithDecryption(
    em,
    PhoneCallParticipant,
    scopeWhere(scope),
    { fields: ['id', 'phoneCallId', 'phoneNumber', 'email', 'organizationId', 'tenantId'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
  const callIds = new Set<string>()
  for (const participant of participants) {
    const emailMatch = emails.has(normalizeEmail(participant.email))
    const phoneMatch = phones.has(normalizePhoneDigits(participant.phoneNumber))
    if (emailMatch || phoneMatch) callIds.add(participant.phoneCallId)
  }
  return Array.from(callIds)
}

async function loadTranscripts(em: EntityManager, scope: PrivacyScope, callIds: string[]) {
  if (callIds.length === 0) return []
  return findWithDecryption(
    em,
    PhoneCallTranscriptVersion,
    { ...scopeWhere(scope), phoneCallId: { $in: callIds } },
    { orderBy: { phoneCallId: 'ASC', version: 'ASC' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
}

/**
 * Transcripts are reached through the call participants a lookup names (email or phone
 * digits), because a call carries no link to a person record. A request that names only a
 * subject id, with no email or phone, finds nothing here until calls gain a person link.
 * Erasure is not offered here yet: `phone_calls.transcript.erase` and its DELETE route serve
 * an erasure request until the Phase 7 subscriber lands.
 */
export function createPhoneCallTranscriptPrivacyHandler(em: EntityManager): PrivacyHandler {
  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const fork = em.fork()
      const callIds = await findCallIdsForLookup(fork, request.scope, request.lookup)
      const transcripts = await loadTranscripts(fork, request.scope, callIds)
      return {
        sections: transcripts.length > 0 ? [{ key: 'phone_call_transcripts', records: transcripts.length }] : [],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const fork = em.fork()
      const callIds = await findCallIdsForLookup(fork, request.scope, request.lookup)
      const transcripts = await loadTranscripts(fork, request.scope, callIds)
      return {
        sections: transcripts.length > 0
          ? [{
              key: 'phone_call_transcripts',
              records: transcripts.map((transcript) => ({
                id: transcript.id,
                phoneCallId: transcript.phoneCallId,
                version: transcript.version,
                providerKey: transcript.providerKey,
                language: transcript.language ?? null,
                segments: transcript.segments,
                text: transcript.text,
                createdAt: transcript.createdAt,
                deletedAt: transcript.deletedAt ?? null,
              })),
            }]
          : [],
      }
    },
  }
}
