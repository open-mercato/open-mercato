import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'menu:topbar:profile-dropdown': 'calendar_sync.injection.profile-calendar-sync-menu',
  'calendar:customers.item-sources': 'calendar_sync.injection.calendar-source',
  'calendar:customers.header-actions': 'calendar_sync.injection.calendar-header-connect',
  'calendar:customers.editor': 'calendar_sync.injection.editor-sync',
  'profile:communication-channels:notice': 'calendar_sync.injection.communication-channels-hub-link',
  'crud-form:customers.customer_interaction:fields': 'calendar_sync.injection.editor-sync',
}

export default injectionTable
