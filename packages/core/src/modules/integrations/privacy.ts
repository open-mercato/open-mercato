import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'integrations:log-pruner',
      queue: 'integration-log-pruner',
      name: 'Integration logs retention prune',
      description: 'Prunes expired integration logs on an installation-wide daily schedule.',
      targetPayload: {},
      tables: ['integration_logs'],
      envVars: ['OM_INTEGRATIONS_INTEGRATION_LOGS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [
    {
      id: 'integrations.user_credentials',
      retentionPolicy: { mode: 'controller_managed', reason: 'Credential records follow integration account lifecycle and controller actions.' },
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
