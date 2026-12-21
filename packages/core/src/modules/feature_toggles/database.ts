import type { DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'

export const databaseDeclarations: DatabaseModuleDeclarations = {
  storageTables: [
    {
      schema: 'public',
      table: 'feature_toggle_audit_logs',
      tenantColumn: null,
      tenantType: null,
      tenantNullable: null,
      classification: 'global',
      reason: 'Legacy audit log table created by feature_toggles migrations without a MikroORM entity or direct tenant column.',
    },
  ],
}
