import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'dashboards.user_dashboards',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'User layouts and widgets follow the account and can be removed when no longer needed.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['dashboard_layouts', 'dashboard_user_widgets', 'dashboard_view_shares', 'dashboard_attention_states'],
      handler: 'dashboardsPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    dashboard_role_widgets: { reason: 'Role-scoped dashboard widget configuration; no personal data' },
  },
}

export default privacy
