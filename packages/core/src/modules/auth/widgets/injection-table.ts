import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'security.profile.sections': [{ widgetId: 'auth.injection.profile-marketing-consent', priority: 600 }],
}

export default injectionTable
