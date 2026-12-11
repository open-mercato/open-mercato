import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    agent_model_price_schedules: {
      reason: 'Model price catalog versions (provider, model, per-meter rates, effective dates, notes); global or tenant-scoped pricing configuration with no subject personal data.',
    },
    agent_pricing_discrepancies: {
      reason: 'Instance-wide price-source disagreement ledger (provider, model, meter, compared rates); resolved_by is a staff audit reference. No subject personal data.',
    },
    agent_pricing_discrepancy_reviews: {
      reason: 'Per-organization accept/dismiss decision on a price discrepancy; resolved_by is a staff audit reference retained with the pricing history. No subject personal data.',
    },
    agent_pricing_watched_models: {
      reason: 'Per-organization list of tracked provider/model ids; configuration only, no personal data.',
    },
  },
}

export default privacy
