import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyErasureRecordRef,
  PrivacyPostEraseContext,
  PrivacyPostEraseHandler,
} from '@open-mercato/shared/modules/privacy'
import { markDeleted, upsertIndexRow } from './indexer'

const logger = createLogger('query_index').child({ component: 'privacy' })

function refKey(ref: { entityType: string; recordId: string; organizationId?: string | null }): string {
  return `${ref.entityType}\0${ref.recordId}\0${ref.organizationId ?? ''}`
}

function dedupeScopedRefs(
  refs: readonly PrivacyErasureRecordRef[],
  scopeOrgId?: string,
): PrivacyErasureRecordRef[] {
  const seen = new Map<string, PrivacyErasureRecordRef>()
  for (const ref of refs) {
    if (!ref.entityType || !ref.recordId) continue
    if (scopeOrgId && ref.organizationId !== null && ref.organizationId !== scopeOrgId) continue
    const key = refKey(ref)
    if (!seen.has(key)) {
      seen.set(key, {
        entityType: ref.entityType,
        recordId: ref.recordId,
        organizationId: ref.organizationId ?? null,
      })
    }
  }
  return Array.from(seen.values())
}

export type QueryIndexPrivacyOps = {
  markDeleted: typeof markDeleted
  upsertIndexRow: typeof upsertIndexRow
}

export function createQueryIndexPrivacyHandler(
  em: EntityManager,
  ops: QueryIndexPrivacyOps = { markDeleted, upsertIndexRow },
): PrivacyPostEraseHandler {
  return {
    async postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const sourceRefs =
        opts.previousPending?.refs && opts.previousPending.refs.length > 0
          ? opts.previousPending.refs
          : context.touchedRefs
      const targetRefs = dedupeScopedRefs(sourceRefs, context.scope.organizationId)
      if (targetRefs.length === 0) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: [],
          pending: null,
        }
      }

      const anonymizedKeys = new Set(context.anonymizedRefs.map((ref) => refKey(ref)))

      if (opts.dryRun) {
        let deletedCount = 0
        let anonymizedCount = 0
        for (const ref of targetRefs) {
          if (anonymizedKeys.has(refKey(ref))) {
            anonymizedCount += 1
          } else {
            deletedCount += 1
          }
        }
        const tableBreakdown: NonNullable<PrivacyEraseResult['tableBreakdown']> = []
        if (deletedCount > 0) {
          tableBreakdown.push({ table: 'entity_indexes', action: 'delete', count: deletedCount })
        }
        if (anonymizedCount > 0) {
          tableBreakdown.push({ table: 'entity_indexes', action: 'anonymize', count: anonymizedCount })
        }
        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown,
          pending: null,
        }
      }

      let deleted = 0
      let anonymized = 0
      const failedRefs: PrivacyErasureRecordRef[] = []

      for (const ref of targetRefs) {
        try {
          await ops.markDeleted(em, {
            entityType: ref.entityType,
            recordId: ref.recordId,
            organizationId: ref.organizationId,
            tenantId: context.scope.tenantId,
            purgeOrphanTokens: true,
          })
          if (anonymizedKeys.has(refKey(ref))) {
            await ops.upsertIndexRow(em, {
              entityType: ref.entityType,
              recordId: ref.recordId,
              organizationId: ref.organizationId,
              tenantId: context.scope.tenantId,
            })
            anonymized += 1
          } else {
            deleted += 1
          }
        } catch (error) {
          logger.warn('Failed to clean query index row during privacy post-erase', {
            err: error,
            entityType: ref.entityType,
            recordId: ref.recordId,
            tenantId: context.scope.tenantId,
          })
          getTelemetryRuntime()?.reportError(error, {
            module: 'query_index',
            code: 'query_index.privacy_post_erase_failed',
            attributes: { entityType: ref.entityType },
          })
          failedRefs.push(ref)
        }
      }

      const tableBreakdown: NonNullable<PrivacyEraseResult['tableBreakdown']> = []
      if (deleted > 0) {
        tableBreakdown.push({ table: 'entity_indexes', action: 'delete', count: deleted })
      }
      if (anonymized > 0) {
        tableBreakdown.push({ table: 'entity_indexes', action: 'anonymize', count: anonymized })
      }

      return {
        deleted,
        anonymized,
        retained: [],
        touched: [],
        filesToDelete: [],
        tableBreakdown,
        pending: failedRefs.length > 0 ? { refs: failedRefs } : null,
      }
    },
  }
}
