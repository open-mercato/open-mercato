import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'backend:layout:footer': [
    {
      widgetId: 'guided_tours.injection.bootstrap',
      kind: 'stack',
      priority: 0,
    },
    {
      widgetId: 'guided_tours.injection.dialog-host',
      kind: 'stack',
      priority: 0,
    },
  ],
  'menu:topbar:profile-dropdown': [
    {
      widgetId: 'guided_tours.injection.profile-menu',
      priority: 80,
    },
  ],
}

export default injectionTable
