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
  ],
  exemptTables: {
    workflow_definitions: {
      reason: 'Workflow process templates; created_by/updated_by are staff audit references with no subject personal data.',
    },
    workflow_definition_drafts: {
      reason: 'Authoring drafts of workflow definitions; no customer or data-subject execution payloads.',
    },
    workflow_definition_metric_rollups: {
      reason: 'Aggregated per-definition operational KPIs; no personal data.',
    },
    workflow_event_triggers: {
      reason: 'Event-to-workflow trigger routing configuration; no personal data.',
    },
  },
}

export default privacy
