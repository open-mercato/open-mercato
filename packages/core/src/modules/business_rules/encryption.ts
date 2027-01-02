import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'business_rules:rule_execution_log',
    fields: [
      { field: 'input_context' },
      { field: 'output_context' },
      { field: 'error_message' },
    ],
  },
  {
    entityId: 'business_rules:business_rule',
    fields: [
      { field: 'success_actions' },
      { field: 'failure_actions' },
    ],
  },
]

export default defaultEncryptionMaps
