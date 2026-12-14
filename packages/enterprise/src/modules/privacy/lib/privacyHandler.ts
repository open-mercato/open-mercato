import { FlushMode } from '@mikro-orm/core'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  PrivacyEraseResult,
  PrivacyExportSection,
  PrivacyFindSubjectsOptions,
  PrivacyHandler,
  PrivacyLookup,
  PrivacyScope,
  PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import { PrivacyRequest, PrivacyRequestAction } from '../data/entities'
import { isValidUuid } from './access'

const REQUEST_SCAN_BATCH_SIZE = 100

const encryptedSubjectLinks: FilterQuery<PrivacyRequest>[] = [
  { candidateSubject: { $ne: null } },
  { verifiedSubject: { $ne: null } },
]

function scopeFilter(scope: PrivacyScope) {
  return {
    tenantId: scope.tenantId,
    deletedAt: null,
    ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
  }
}

function subjectLinkFilter(subject: PrivacySubject): FilterQuery<PrivacyRequest>[] {
  const links = [...encryptedSubjectLinks]
  if (isValidUuid(subject.id)) {
    const scalarId = subject.id.trim()
    if (subject.kind === 'customer_accounts:user') links.push({ requesterActorId: scalarId })
    if (subject.kind === 'auth:user') {
      links.push({ recordedByUserId: scalarId }, { verifiedByUserId: scalarId })
    }
  }
  return links
}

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
  async function* scanRequests(
    scope: PrivacyScope,
    links: FilterQuery<PrivacyRequest>[],
    options?: PrivacyFindSubjectsOptions,
    reader = em.fork(),
  ): AsyncGenerator<PrivacyRequest[]> {
    let afterId: string | undefined
    while (true) {
      if (options?.markScanIncomplete && options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        options.markScanIncomplete()
        return
      }
      const batch = await findWithDecryption(
        reader,
        PrivacyRequest,
        {
          ...scopeFilter(scope),
          $or: links,
          ...(afterId ? { id: { $gt: afterId } } : {}),
        },
        { orderBy: { id: 'asc' }, limit: REQUEST_SCAN_BATCH_SIZE, disableIdentityMap: true },
        scope,
      )
      if (batch.length === 0) return
      yield batch
      if (batch.length < REQUEST_SCAN_BATCH_SIZE) return
      afterId = batch[batch.length - 1].id
    }
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup, options): Promise<PrivacySubject[]> {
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
      const scalarIds = [...lookupIds].filter(isValidUuid)
      const links = [...encryptedSubjectLinks]
      if (scalarIds.length > 0) links.push({ requesterActorId: { $in: scalarIds } })
      const seen = new Map<string, PrivacySubject>()
      for await (const batch of scanRequests(scope, links, options)) {
        for (const row of batch) {
          const requester = row.requesterActorId ? { kind: 'customer_accounts:user', id: row.requesterActorId } : null
          for (const link of [requester, row.verifiedSubject, row.candidateSubject]) {
            if (link && lookupIds.has(link.id)) {
              const { kind, id } = link
              seen.set(`${kind}\0${id}`, { kind, id })
            }
          }
        }
      }
      return Array.from(seen.values())
    },

    async countSubject({ scope, subject }) {
      let records = 0
      if (subject) {
        for await (const batch of scanRequests(scope, subjectLinkFilter(subject))) {
          records += batch.filter((row) => matchesSubject(row, subject)).length
        }
      }
      return {
        sections: [{ key: 'privacy_requests', records }],
        files: 0,
      }
    },

    async exportSubject({ scope, subject }) {
      const entries: Array<{ createdAt: number; record: PrivacyExportSection['records'][number] }> = []
      if (subject) {
        for await (const batch of scanRequests(scope, subjectLinkFilter(subject))) {
          for (const row of batch) {
            if (!matchesSubject(row, subject)) continue
            entries.push({
              createdAt: row.createdAt.getTime(),
              record: {
                id: row.id,
                receipt: row.receipt,
                requestedRight: row.requestedRight,
                source: row.source,
                state: row.state,
                receivedAt: row.receivedAt.toISOString(),
                closedAt: row.closedAt ? row.closedAt.toISOString() : null,
                disposition: row.disposition ?? null,
              },
            })
          }
        }
      }
      entries.sort((left, right) => right.createdAt - left.createdAt)
      return {
        sections: [
          {
            key: 'privacy_requests',
            records: entries.map((entry) => entry.record),
          },
        ],
      }
    },

    async eraseSubject({ scope, subject }, opts): Promise<PrivacyEraseResult> {
      let anonymized = 0
      const counts = { closed: 0, open: 0, latestRetention: null as Date | null }
      const touched: PrivacyEraseResult['touched'] = []

      async function scrub(row: PrivacyRequest, writer?: EntityManager) {
        if (row.state !== 'closed') {
          counts.open += 1
          return
        }
        counts.closed += 1
        if (row.retentionExpiresAt instanceof Date && (!counts.latestRetention || row.retentionExpiresAt > counts.latestRetention)) {
          counts.latestRetention = row.retentionExpiresAt
        }
        const needsScrub = Boolean(
          row.candidateSubject || row.verifiedSubject || row.controllerReference || row.sourceIp || row.requesterActorId,
        )
        if (!needsScrub) return
        anonymized += 1
        touched.push({ entityType: 'privacy:privacy_request', recordId: row.id, organizationId: row.organizationId ?? null })
        if (writer) {
          const now = new Date()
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
          row.updatedAt = new Date(Math.max(now.getTime(), row.updatedAt.getTime() + 1))
          const actions = await findWithDecryption(writer, PrivacyRequestAction, {
            requestId: row.id,
            tenantId: row.tenantId,
            organizationId: row.organizationId ?? null,
          }, undefined, scope)
          for (const action of actions) {
            if (action.targetSubject) {
              action.targetSubject = null
              action.updatedAt = now
            }
          }
        }
      }

      async function eraseMatched(target: PrivacySubject, writer?: EntityManager) {
        for await (const batch of scanRequests(scope, subjectLinkFilter(target), undefined, writer)) {
          const matched = batch.filter((row) => matchesSubject(row, target))
          if (matched.length === 0) continue
          if (!writer) {
            for (const row of matched) await scrub(row)
            continue
          }
          const closedIds: string[] = []
          for (const row of matched) {
            if (row.state === 'closed') {
              await writer.execute('select pg_advisory_xact_lock(hashtext(?))', [`privacy_request:${row.id.toLowerCase()}`])
              closedIds.push(row.id)
            } else {
              counts.open += 1
            }
          }
          if (closedIds.length === 0) continue
          const closed = await findWithDecryption(writer, PrivacyRequest, {
            ...scopeFilter(scope),
            id: { $in: closedIds },
          }, { refresh: true }, scope)
          for (const row of closed) if (matchesSubject(row, target)) await scrub(row, writer)
          await writer.flush()
          writer.clear()
        }
      }

      if (subject) {
        if (opts.dryRun) {
          await eraseMatched(subject)
        } else {
          const writer = em.fork({ flushMode: FlushMode.COMMIT })
          await writer.transactional(async (transaction) => eraseMatched(subject, transaction))
        }
      }

      const retained: PrivacyEraseResult['retained'] = []
      if (counts.open > 0) {
        retained.push({
          table: 'privacy_requests',
          count: counts.open,
          reason: 'open_case',
          retainedUntil: null,
        })
      }
      if (counts.closed > 0) {
        retained.push({
          table: 'privacy_requests',
          count: counts.closed,
          reason: 'legal_retention',
          retainedUntil: counts.latestRetention?.toISOString() ?? null,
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
