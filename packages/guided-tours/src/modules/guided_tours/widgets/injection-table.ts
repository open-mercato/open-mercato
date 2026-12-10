import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'backend:layout:footer': [
    {
      widgetId: 'guided_tours.injection.bootstrap',
      kind: 'stack',
      priority: 0,
    },
  ],
}

export default injectionTable
