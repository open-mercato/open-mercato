import type { DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'

export const databaseDeclarations: DatabaseModuleDeclarations = {
  tableClassification: 'identity',
  tables: [
    {
      table: 'security_known_devices',
      classification: 'deferred',
      reason: 'Known devices remain application-scoped until sign-in event processing and retention are reviewed for RLS enrollment.',
    },
    {
      table: 'security_sign_in_attempts',
      classification: 'deferred',
      reason: 'Sign-in history remains application-scoped until event processing, reads and retention are reviewed for RLS enrollment.',
    },
    {
      table: 'security_sign_in_mfa_receipts',
      classification: 'deferred',
      reason: 'Sign-in MFA receipts remain application-scoped until challenge completion and event reconciliation are reviewed for RLS enrollment.',
    },
    {
      table: 'security_sign_in_notification_intents',
      classification: 'deferred',
      reason: 'Sign-in alert intents remain application-scoped until notification delivery and retry paths are reviewed for RLS enrollment.',
    },
  ],
}
