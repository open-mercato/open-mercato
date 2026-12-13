import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'integrations.user_credentials',
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['integration_credentials'],
      handler: 'integrationsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    integration_logs: { reason: 'Operational integration logs bounded by age retention; no subject-keyed personal store' },
    integration_states: { reason: 'Tenant and organization integration state and health status; no personal data' },
    sync_external_id_mappings: { reason: 'Opaque internal-to-external ID mapping references; no personal data' },
  },
}

export default privacy
