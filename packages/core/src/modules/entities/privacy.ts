import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'entities.custom_field_values',
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user', 'staff:team_member'],
      tables: ['custom_field_values'],
      handler: 'entitiesPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'post_erase',
      eraseOrder: 10,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'post_erase'],
      identifierKinds: ['national_id', 'tax_id', 'email', 'phone'],
    },
  ],
  exemptTables: {
    custom_entities: { reason: 'Custom entity schema definitions; no personal data' },
    custom_entities_storage: {
      reason: 'Tenant-defined custom entity records without a fixed owning module; stated limit in privacy spec',
    },
    custom_field_defs: { reason: 'Custom field schema definitions; no personal data' },
    custom_field_entity_configs: { reason: 'Fieldset layout configuration; no personal data' },
    encryption_maps: { reason: 'Encryption field configuration; no personal data' },
  },
}

export default privacy
