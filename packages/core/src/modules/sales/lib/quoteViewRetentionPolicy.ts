import type { ModuleRetentionPolicyProvider } from '@open-mercato/shared/lib/db/retentionProvider'
import {
  QUOTE_VIEW_RETENTION_DEFAULT_DAYS,
  QUOTE_VIEW_RETENTION_MAX_DAYS,
  QUOTE_VIEW_RETENTION_MIN_DAYS,
} from '../data/validators'

export const QUOTE_VIEW_RETENTION_CANONICAL_ENTITY_ID = 'sales.SalesQuoteView'

export function createSalesQuoteViewRetentionProvider(): ModuleRetentionPolicyProvider {
  return {
    moduleId: 'sales',
    resolvePolicy({ canonicalEntityId }) {
      if (canonicalEntityId !== QUOTE_VIEW_RETENTION_CANONICAL_ENTITY_ID) return null
      return {
        status: 'active',
        moduleId: 'sales',
        canonicalEntityId,
        triggerKind: 'scheduled_worker',
        policySourceKey: 'sales.databaseUsage.quoteViews.source',
        summaryKey: 'sales.databaseUsage.quoteViews.summary',
        summaryParams: { days: QUOTE_VIEW_RETENTION_DEFAULT_DAYS },
        guidanceKeys: [
          'sales.databaseUsage.quoteViews.guidance.perOrganization',
          'sales.databaseUsage.quoteViews.guidance.orphans',
        ],
        effectiveRules: [
          {
            labelKey: 'sales.databaseUsage.quoteViews.rules.retentionDays.label',
            valueKey: 'sales.databaseUsage.quoteViews.rules.retentionDays.value',
            valueParams: {
              days: QUOTE_VIEW_RETENTION_DEFAULT_DAYS,
              min: QUOTE_VIEW_RETENTION_MIN_DAYS,
              max: QUOTE_VIEW_RETENTION_MAX_DAYS,
            },
          },
        ],
      }
    },
  }
}
