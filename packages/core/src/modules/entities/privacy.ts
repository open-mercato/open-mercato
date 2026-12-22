import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'entities.custom_field_values',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Values follow the owning record and the retention period for its business purpose.',
      },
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
    {
      id: 'entities.custom_entity_records',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller sets retention according to the purpose of each custom entity definition.',
      },
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user', 'staff:team_member'],
      tables: ['custom_entities_storage'],
      handler: 'entitiesCustomRecordsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 90,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id', 'person_id', 'portal_user_id', 'team_member_id'],
      alwaysEvaluateOnErasure: true,
    },
  ],
  exemptTables: {
    custom_entities: { reason: 'Custom entity schema and privacy-policy definitions; no personal data' },
    custom_field_defs: { reason: 'Custom field schema definitions; no personal data' },
    custom_field_entity_configs: { reason: 'Fieldset layout configuration; no personal data' },
    encryption_maps: { reason: 'Encryption field configuration; no personal data' },
  },
}

export default privacy
