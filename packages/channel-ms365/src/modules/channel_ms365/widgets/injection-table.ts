import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'profile:communication-channels:connect': [
    {
      widgetId: 'channel_ms365.injection.connect',
      priority: 110,
    },
  ],
  'data-table:customers.people.list:toolbar': [
    {
      widgetId: 'channel_ms365.injection.contacts-import-button',
      priority: 60,
    },
  ],
}

export default injectionTable
