import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'dashboards.user_view_state',
      subjectKinds: ['auth:user'],
      tables: ['dashboard_view_shares', 'dashboard_attention_states'],
      handler: 'dashboardsPrivacyHandler',
      eraseMode: 'delete',
      identifierKinds: ['user_id'],
    },
  ],
}

export default privacy
