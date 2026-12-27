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
    {
      key: 'integrations:credentials-pruner',
      queue: 'integration-credentials-pruner',
      name: 'Integration credentials retention prune',
      description:
        'Purges soft-deleted and orphaned per-user integration credentials after the disconnect undo window.',
      targetPayload: {},
      tables: ['integration_credentials'],
      envVars: ['OM_INTEGRATIONS_ORPHANED_CREDENTIALS_RETENTION_HOURS'],
    },
  ],
  dataClasses: [
    {
      id: 'integrations.user_credentials',
      retentionPolicy: {
        mode: 'operational',
        scheduleKeys: ['integrations:credentials-pruner'],
        reason:
          'Active credential records follow integration account lifecycle; soft-deleted and orphaned per-user credentials are purged after the disconnect undo window.',
      },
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
