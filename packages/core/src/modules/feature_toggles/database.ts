import type { DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'

export const databaseDeclarations: DatabaseModuleDeclarations = {
  storageTables: [
    {
      schema: 'public',
      table: 'feature_toggle_audit_logs',
      tenantColumn: null,
      tenantType: null,
      tenantNullable: true,
      classification: 'deferred',
      reason: 'Legacy audit log table created by feature_toggles migrations without a MikroORM entity.',
    },
  ],
}
