import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'
import { channelTeamsDetailWidgetSpotId } from '../integration'

export const injectionTable: ModuleInjectionTable = {
  'profile:communication-channels:connect': [
    {
      widgetId: 'channel_teams.injection.connect',
      priority: 100,
    },
  ],
  [channelTeamsDetailWidgetSpotId]: [
    {
      widgetId: 'channel_teams.injection.integration-detail',
      priority: 40,
      kind: 'group',
      groupLabel: 'channel_teams.integration.setup.title',
    },
  ],
}

export default injectionTable
