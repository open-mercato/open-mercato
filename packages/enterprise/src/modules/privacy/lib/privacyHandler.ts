import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyEraseResult,
  PrivacyHandler,
  PrivacyLookup,
  PrivacyScope,
  PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { PrivacyRequest, PrivacyRequestAction } from '../data/entities'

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
  const loadScopedRequests = async (scope: PrivacyScope, fork: EntityManager = em.fork()): Promise<PrivacyRequest[]> => {
    const where: Record<string, unknown> = { tenantId: scope.tenantId, deletedAt: null }
    if (scope.organizationId) where.organizationId = scope.organizationId
    return findWithDecryption(fork, PrivacyRequest, where, { orderBy: { createdAt: 'desc' } }, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? undefined,
    })
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      const lookupIds = new Set(
        (lookup.identifiers ?? [])
          .filter(
            (entry) =>
              (entry.kind === 'user_id' || entry.kind === 'portal_user_id' || entry.kind === 'person_id') &&
              entry.value.trim().length > 0,
          )
          .map((entry) => entry.value.trim()),
      )
      if (lookupIds.size === 0) return []
      const rows = await loadScopedRequests(scope)
      const seen = new Map<string, PrivacySubject>()
      for (const row of rows) {
        if (row.requesterActorId && lookupIds.has(row.requesterActorId)) {
          const hit: PrivacySubject = { kind: 'customer_accounts:user', id: row.requesterActorId }
          seen.set(`${hit.kind}\0${hit.id}`, hit)
        }
        if (row.verifiedSubject && lookupIds.has(row.verifiedSubject.id)) {
          const hit: PrivacySubject = { kind: row.verifiedSubject.kind, id: row.verifiedSubject.id }
          seen.set(`${hit.kind}\0${hit.id}`, hit)
        }
        if (row.candidateSubject && lookupIds.has(row.candidateSubject.id)) {
          const hit: PrivacySubject = { kind: row.candidateSubject.kind, id: row.candidateSubject.id }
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

    async eraseSubject({ scope, subject }, opts): Promise<PrivacyEraseResult> {
      const fork = em.fork()
      const matched = subject ? (await loadScopedRequests(scope, fork)).filter((row) => matchesSubject(row, subject)) : []
      const now = new Date()
      let anonymized = 0
      const retainedClosed: PrivacyRequest[] = []
      const retainedOpen: PrivacyRequest[] = []
      const touched: PrivacyEraseResult['touched'] = []

      for (const row of matched) {
        if (row.state !== 'closed') {
          // Active/open requests cannot be erased mid-fulfillment; retain as legal/accountability obligation.
          retainedOpen.push(row)
          continue
        }
        retainedClosed.push(row)
        const needsScrub = Boolean(
          row.candidateSubject || row.verifiedSubject || row.controllerReference || row.sourceIp || row.requesterActorId,
        )
        if (!needsScrub) continue
        anonymized += 1
        touched.push({ entityType: 'privacy:privacy_request', recordId: row.id, organizationId: row.organizationId ?? null })
        if (!opts.dryRun) {
          row.candidateSubject = null
          row.verifiedSubject = null
          row.controllerReference = null
          row.requesterActorId = null
          if (row.sourceIp) {
            row.sourceIp = null
            row.sourceIpAttribution = 'scrubbed'
            row.sourceIpScrubbedAt = row.sourceIpScrubbedAt ?? now
          }
          row.evidenceScrubbedAt = now
          row.updatedAt = now
          const actions = await fork.find(PrivacyRequestAction, { requestId: row.id, tenantId: row.tenantId })
          for (const action of actions) {
            if (action.targetSubject) {
              action.targetSubject = null
              action.updatedAt = now
            }
          }
        }
      }

      if (!opts.dryRun && anonymized > 0) {
        await fork.flush()
      }

      const retained: PrivacyEraseResult['retained'] = []
      if (retainedOpen.length > 0) {
        retained.push({
          table: 'privacy_requests',
          count: retainedOpen.length,
          reason: 'open_case',
          retainedUntil: null,
        })
      }
      if (retainedClosed.length > 0) {
        const latestRetention = retainedClosed
          .map((row) => row.retentionExpiresAt)
          .filter((d): d is Date => d instanceof Date)
          .sort((a, b) => b.getTime() - a.getTime())[0]
        retained.push({
          table: 'privacy_requests',
          count: retainedClosed.length,
          reason: 'legal_retention',
          retainedUntil: latestRetention ? latestRetention.toISOString() : null,
        })
      }

      return {
        deleted: 0,
        anonymized,
        retained,
        touched,
        filesToDelete: [],
      }
    },
  }
}
