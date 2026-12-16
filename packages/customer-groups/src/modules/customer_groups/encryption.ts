import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'customer_groups:customer_credit_account',
    fields: [{ field: 'hold_reason' }],
  },
  {
    entityId: 'customer_groups:customer_credit_ledger_entry',
    fields: [{ field: 'note' }],
  },
]

export default defaultEncryptionMaps
