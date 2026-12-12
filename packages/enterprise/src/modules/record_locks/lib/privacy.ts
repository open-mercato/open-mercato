import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  resolveEffectiveEraseMode,
  type PrivacyCountResult,
  type PrivacyEraseBlocker,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyRetainedEntry,
  type PrivacyScope,
} from '@open-mercato/shared/modules/privacy'
import { RecordLock, RecordLockConflict } from '../data/entities'

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) return { tenantId: scope.tenantId }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

export function createRecordLocksPrivacyHandler(em: EntityManager): PrivacyHandler {
  const loadRows = async (request: PrivacyRequest) => {
    if (!request.subject || request.subject.kind !== 'auth:user' || !request.scope.tenantId) return null
    const userId = request.subject.id
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const [locks, conflicts] = await Promise.all([
      findWithDecryption(
        em,
        RecordLock,
        { ...scopeWhere(request.scope), lockedByUserId: userId },
        { orderBy: { lockedAt: 'asc' } },
        decryptScope,
      ),
      findWithDecryption(
        em,
        RecordLockConflict,
        {
          $and: [
            scopeWhere(request.scope),
            {
              $or: [
                { conflictActorUserId: userId },
                { incomingActorUserId: userId },
              ],
            },
          ],
        } as FilterQuery<RecordLockConflict>,
        { orderBy: { createdAt: 'asc' } },
        decryptScope,
      ),
    ])
    const ownConflicts: RecordLockConflict[] = []
    const otherPartyConflicts: RecordLockConflict[] = []
    for (const conflict of conflicts) {
      const otherActor =
        conflict.conflictActorUserId !== userId ||
        (conflict.incomingActorUserId !== null && conflict.incomingActorUserId !== userId)
      if (otherActor) otherPartyConflicts.push(conflict)
      else ownConflicts.push(conflict)
    }
    return { locks, ownConflicts, otherPartyConflicts }
  }

  return {
    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const data = await loadRows(request)
      if (!data) return { sections: [], files: 0 }
      const conflictCount = data.ownConflicts.length + data.otherPartyConflicts.length
      return {
        sections: [
          ...(data.locks.length > 0 ? [{ key: 'record_locks', records: data.locks.length }] : []),
          ...(conflictCount > 0 ? [{ key: 'record_lock_conflicts', records: conflictCount }] : []),
        ],
        files: 0,
      }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const data = await loadRows(request)
      if (!data) return { sections: [] }
      const sections: PrivacyExportResult['sections'] = []
      if (data.locks.length > 0) {
        sections.push({
          key: 'record_locks',
          records: data.locks.map((lock) => ({
            id: lock.id,
            resourceKind: lock.resourceKind,
            resourceId: lock.resourceId,
            strategy: lock.strategy,
            status: lock.status,
            lockedByIp: lock.lockedByIp ?? null,
            lockedAt: toIso(lock.lockedAt),
            expiresAt: toIso(lock.expiresAt),
            releasedAt: toIso(lock.releasedAt),
          })),
        })
      }
      const allConflicts = [...data.ownConflicts, ...data.otherPartyConflicts]
      if (allConflicts.length > 0) {
        sections.push({
          key: 'record_lock_conflicts',
          records: allConflicts.map((conflict) => ({
            id: conflict.id,
            resourceKind: conflict.resourceKind,
            resourceId: conflict.resourceId,
            status: conflict.status,
            resolution: conflict.resolution ?? null,
            createdAt: toIso(conflict.createdAt),
            resolvedAt: toIso(conflict.resolvedAt),
          })),
        })
      }
      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const data = await loadRows(request)
      if (!data || !request.subject) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          deletedRefs: [],
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown: [],
        }
      }

      const mode = resolveEffectiveEraseMode(opts, 'delete')
      const retained: PrivacyRetainedEntry[] = []
      const blockers: PrivacyEraseBlocker[] = []

      if (data.otherPartyConflicts.length > 0) {
        retained.push({
          table: 'record_lock_conflicts',
          count: data.otherPartyConflicts.length,
          reason: 'other_party',
          retainedUntil: null,
          subject: request.subject,
          disposition: 'independent_evidence',
        })
        if (mode === 'hard_delete' && !opts.fallbackToAnonymize) {
          blockers.push({
            table: 'record_lock_conflicts',
            count: data.otherPartyConflicts.length,
            reason: 'other_party',
            subject: request.subject,
            retainedUntil: null,
            canFallbackAnonymize: true,
          })
        }
      }

      const deletedRefs: PrivacyRecordRef[] = [
        ...data.locks.map((row) => ({
          entityType: 'record_locks:record_lock',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
        ...data.ownConflicts.map((row) => ({
          entityType: 'record_locks:record_lock_conflict',
          recordId: row.id,
          organizationId: row.organizationId ?? null,
        })),
      ]

      const tableBreakdown: PrivacyEraseTableBreakdown[] = [
        ...(data.locks.length > 0 ? [{ table: 'record_locks', action: 'delete' as const, count: data.locks.length }] : []),
        ...(data.ownConflicts.length > 0 ? [{ table: 'record_lock_conflicts', action: 'delete' as const, count: data.ownConflicts.length }] : []),
        ...(data.otherPartyConflicts.length > 0
          ? [{
              table: 'record_lock_conflicts',
              action: blockers.length > 0 ? ('blocked' as const) : ('retain' as const),
              count: data.otherPartyConflicts.length,
              reason: 'other_party' as const,
            }]
          : []),
      ]

      if (opts.dryRun || blockers.length > 0 || deletedRefs.length === 0) {
        return {
          deleted: blockers.length > 0 ? 0 : deletedRefs.length,
          anonymized: 0,
          retained,
          touched: blockers.length > 0 ? [] : deletedRefs,
          deletedRefs: blockers.length > 0 ? [] : deletedRefs,
          anonymizedRefs: [],
          filesToDelete: [],
          blockers,
          tableBreakdown,
        }
      }

      const mutate = async (tx: EntityManager): Promise<PrivacyEraseResult> => {
        if (data.locks.length > 0) {
          await tx.nativeDelete(RecordLock, { id: { $in: data.locks.map((r) => r.id) } })
        }
        if (data.ownConflicts.length > 0) {
          await tx.nativeDelete(RecordLockConflict, { id: { $in: data.ownConflicts.map((r) => r.id) } })
        }
        return {
          deleted: deletedRefs.length,
          anonymized: 0,
          retained,
          touched: deletedRefs,
          deletedRefs,
          anonymizedRefs: [],
          filesToDelete: [],
          blockers: [],
          tableBreakdown,
        }
      }

      if (opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', mutate)
      }
      return em.fork().transactional(mutate)
    },
  }
}
