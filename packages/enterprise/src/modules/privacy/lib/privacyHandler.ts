import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyHandler,
  PrivacyLookup,
  PrivacyScope,
  PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { PrivacyRequest } from '../data/entities'

function matchesSubject(row: PrivacyRequest, subject: PrivacySubject): boolean {
  if (subject.kind === 'customer_accounts:user' && row.requesterActorId === subject.id) return true
  if (subject.kind === 'auth:user' && (row.recordedByUserId === subject.id || row.verifiedByUserId === subject.id)) {
    return true
  }
  if (row.verifiedSubject?.kind === subject.kind && row.verifiedSubject?.id === subject.id) return true
  if (row.candidateSubject?.kind === subject.kind && row.candidateSubject?.id === subject.id) return true
  return false
}

export function createPrivacyRequestsPrivacyHandler(em: EntityManager): PrivacyHandler {
  const loadScopedRequests = async (scope: PrivacyScope): Promise<PrivacyRequest[]> => {
    const where: Record<string, unknown> = { tenantId: scope.tenantId, deletedAt: null }
    if (scope.organizationId) where.organizationId = scope.organizationId
    return findWithDecryption(em.fork(), PrivacyRequest, where, { orderBy: { createdAt: 'desc' } }, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? undefined,
    })
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      const userIds = new Set(
        (lookup.identifiers ?? [])
          .filter((entry) => entry.kind === 'user_id' && entry.value.trim().length > 0)
          .map((entry) => entry.value.trim()),
      )
      if (userIds.size === 0) return []
      const rows = await loadScopedRequests(scope)
      const seen = new Map<string, PrivacySubject>()
      for (const row of rows) {
        if (row.requesterActorId && userIds.has(row.requesterActorId)) {
          const hit: PrivacySubject = { kind: 'customer_accounts:user', id: row.requesterActorId }
          seen.set(`${hit.kind}\0${hit.id}`, hit)
        }
        if (row.verifiedSubject && userIds.has(row.verifiedSubject.id)) {
          const hit: PrivacySubject = { kind: row.verifiedSubject.kind, id: row.verifiedSubject.id }
          seen.set(`${hit.kind}\0${hit.id}`, hit)
        }
      }
      return Array.from(seen.values())
    },

    async countSubject({ scope, subject }) {
      const rows = subject ? (await loadScopedRequests(scope)).filter((row) => matchesSubject(row, subject)) : []
      return {
        sections: [{ key: 'privacy_requests', records: rows.length }],
        files: 0,
      }
    },

    async exportSubject({ scope, subject }) {
      const rows = subject ? (await loadScopedRequests(scope)).filter((row) => matchesSubject(row, subject)) : []
      return {
        sections: [
          {
            key: 'privacy_requests',
            records: rows.map((row) => ({
              id: row.id,
              receipt: row.receipt,
              requestedRight: row.requestedRight,
              source: row.source,
              state: row.state,
              receivedAt: row.receivedAt.toISOString(),
              closedAt: row.closedAt ? row.closedAt.toISOString() : null,
              disposition: row.disposition ?? null,
            })),
          },
        ],
      }
    },
  }
}
