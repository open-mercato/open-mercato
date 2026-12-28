import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

const banner = { widgetId: 'upgrade_actions.injection.banner' }

export const injectionTable: ModuleInjectionTable = {
  'backend:layout:top': [banner],
}

export default injectionTable
