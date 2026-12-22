import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'workflows.instances',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Workflow records follow the business process and its investigation and recordkeeping needs.',
      },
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
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Workflow definitions and triggers retain attribution for as long as needed for configuration accountability.',
      },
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
