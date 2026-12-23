import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  PrivacyEraseOptions,
  PrivacyEraseResult,
  PrivacyErasureRecordRef,
  PrivacyPostEraseContext,
  PrivacyPostEraseHandler,
} from '@open-mercato/shared/modules/privacy'
import {
  bumpEpochAndPurgeEmailThreadSummaries,
  countEmailThreadSummaries,
  emitEmailThreadSummaryIndexPurge,
  type EmailThreadSummaryEventBus,
} from './emailThreadSummaryStore'

const SUMMARY_TABLE = 'customer_email_thread_summaries'
const SOURCE_REF_PREFIXES = ['customers:', 'messages:', 'communication_channels:'] as const

export type EmailThreadSummaryPrivacyOps = {
  countEmailThreadSummaries: typeof countEmailThreadSummaries
  bumpEpochAndPurgeEmailThreadSummaries: typeof bumpEpochAndPurgeEmailThreadSummaries
  emitEmailThreadSummaryIndexPurge: typeof emitEmailThreadSummaryIndexPurge
}

const defaultOps: EmailThreadSummaryPrivacyOps = {
  countEmailThreadSummaries,
  bumpEpochAndPurgeEmailThreadSummaries,
  emitEmailThreadSummaryIndexPurge,
}

function touchesEmailSources(refs: readonly PrivacyErasureRecordRef[]): boolean {
  return refs.some((ref) => SOURCE_REF_PREFIXES.some((prefix) => ref.entityType.startsWith(prefix)))
}

function buildResult(purgedRows: number): PrivacyEraseResult {
  return {
    deleted: 0,
    anonymized: 0,
    retained: [],
    touched: [],
    filesToDelete: [],
    tableBreakdown: purgedRows > 0 ? [{ table: SUMMARY_TABLE, action: 'delete', count: purgedRows }] : [],
    pending: null,
  }
}

/**
 * Post-erase driver of the AI email summary cache. A summary can quote a data
 * subject through paths no column traces (mail inherited onto another person's
 * thread, signatures, erased link payloads), so any erasure that touched CRM,
 * message or channel records purges every summary in the request scope and
 * bumps the tenant's erasure epoch. The rows are a cache and regenerate on
 * demand.
 *
 * Reporting is digest-stable on purpose: `deleted` stays 0 and the purged row
 * count goes only to `tableBreakdown`, which the erasure plan digest does not
 * hash. An org-wide cache count would otherwise change whenever a colleague
 * generates a summary and turn a previewed plan stale.
 */
export function createCustomersEmailThreadSummaryPrivacyHandler(
  em: EntityManager,
  resolveEventBus: () => EmailThreadSummaryEventBus | null,
  ops: EmailThreadSummaryPrivacyOps = defaultOps,
): PrivacyPostEraseHandler {
  return {
    async postErase(context: PrivacyPostEraseContext, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const refs = [...context.touchedRefs, ...context.deletedRefs, ...context.anonymizedRefs]
      if (!touchesEmailSources(refs)) return buildResult(0)
      const scope = { tenantId: context.scope.tenantId, organizationId: context.scope.organizationId ?? null }
      if (opts.dryRun) return buildResult(await ops.countEmailThreadSummaries(em, scope))
      const purgedRows = await ops.bumpEpochAndPurgeEmailThreadSummaries(em, scope)
      await ops.emitEmailThreadSummaryIndexPurge(em, resolveEventBus(), scope)
      return buildResult(purgedRows)
    },
  }
}
