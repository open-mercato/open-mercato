import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'workflows.instances',
      subjectKinds: ['customers:person', 'customer_accounts:user', 'auth:user'],
      identifierKinds: ['person_id', 'portal_user_id', 'user_id'],
      tables: [
        'workflow_instances',
        'step_instances',
        'workflow_branch_instances',
        'user_tasks',
        'workflow_events',
      ],
      handler: 'workflowsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 45,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
    {
      id: 'workflows.staff_attribution',
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['workflow_definitions', 'workflow_definition_drafts', 'workflow_event_triggers'],
      handler: 'workflowsActorPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase', 'retention'],
    },
  ],
  exemptTables: {
    workflow_definition_metric_rollups: {
      reason: 'Aggregated per-definition operational KPIs; no personal data.',
    },
  },
}

export default privacy
