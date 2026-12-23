import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'calendar_sync:providers:connect': [
    {
      widgetId: 'channel_google_calendar.injection.connect',
      priority: 100,
    },
  ],
}

export default injectionTable
