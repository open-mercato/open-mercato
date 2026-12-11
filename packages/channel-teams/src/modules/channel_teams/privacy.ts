import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'channel_teams.user_links',
      subjectKinds: ['auth:user'],
      tables: ['channel_teams_user_links', 'channel_teams_notification_deliveries'],
      handler: 'channelTeamsPrivacyHandler',
      eraseMode: 'delete',
      identifierKinds: ['user_id'],
    },
  ],
}

export default privacy
