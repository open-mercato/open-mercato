import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'channel_google_calendar',
  title: 'Google Calendar (Enterprise)',
  version: '0.11.0',
  description: 'Commercial Enterprise Google Calendar provider for the Calendar Sync Hub.',
  author: 'Open Mercato Team',
  license: 'SEE LICENSE IN LICENSE.md',
  requires: ['communication_channels', 'calendar_sync'],
}
