import type { EntityId } from '@open-mercato/shared/modules/entities'
import type {
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyErasureRecordRef,
  PrivacyPostEraseContext,
  PrivacyPostEraseHandler,
} from '@open-mercato/shared/modules/privacy'
import { reportSearchError } from '../../../lib/debug'

export type SearchPrivacyServiceLike = {
  delete(entityId: string, recordId: string, tenantId: string, options: { requireAcknowledgement: true }): Promise<void>
}

export type SearchPrivacyIndexerLike = {
  indexRecordById(params: {
    entityId: EntityId
    recordId: string
    tenantId: string
    organizationId?: string | null
  }): Promise<{ action: 'indexed' | 'skipped'; reason?: string }>
}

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

export function createSearchPrivacyHandler(deps: {
  searchService?: SearchPrivacyServiceLike | null
  searchIndexer?: SearchPrivacyIndexerLike | null
}): PrivacyPostEraseHandler {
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
          if (anonymizedKeys.has(refKey(ref))) anonymizedCount += 1
          else deletedCount += 1
        }
        const tableBreakdown: NonNullable<PrivacyEraseResult['tableBreakdown']> = []
        if (deletedCount > 0) {
          tableBreakdown.push({ table: 'search_indexes', action: 'delete', count: deletedCount })
        }
        if (anonymizedCount > 0) {
          tableBreakdown.push({ table: 'search_indexes', action: 'anonymize', count: anonymizedCount })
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

      if (!deps.searchService) {
        return {
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          tableBreakdown: [],
          pending: { refs: targetRefs },
        }
      }

      let deleted = 0
      let anonymized = 0
      const failedRefs: PrivacyErasureRecordRef[] = []

      for (const ref of targetRefs) {
        try {
          await deps.searchService.delete(ref.entityType, ref.recordId, context.scope.tenantId, { requireAcknowledgement: true })
          if (anonymizedKeys.has(refKey(ref))) {
            if (deps.searchIndexer) {
              await deps.searchIndexer.indexRecordById({
                entityId: ref.entityType as EntityId,
                recordId: ref.recordId,
                tenantId: context.scope.tenantId,
                organizationId: ref.organizationId,
              })
            }
            anonymized += 1
          } else {
            deleted += 1
          }
        } catch (error) {
          reportSearchError('SearchPrivacyHandler', error, 'search.privacy_post_erase_failed')
          failedRefs.push(ref)
        }
      }

      const tableBreakdown: NonNullable<PrivacyEraseResult['tableBreakdown']> = []
      if (deleted > 0) {
        tableBreakdown.push({ table: 'search_indexes', action: 'delete', count: deleted })
      }
      if (anonymized > 0) {
        tableBreakdown.push({ table: 'search_indexes', action: 'anonymize', count: anonymized })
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
