import type { NotificationChannelDefinition } from '@open-mercato/shared/modules/notifications/types'

export const notificationChannels: NotificationChannelDefinition[] = [
  {
    id: 'teams',
    labelKey: 'channel_teams.notifications.channel.label',
    descriptionKey: 'channel_teams.notifications.channel.hint',
    order: 40,
  },
]

export default notificationChannels
