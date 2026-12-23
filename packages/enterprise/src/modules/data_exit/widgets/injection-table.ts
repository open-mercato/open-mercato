import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'crud-form:entities:custom_field_definition:fields': [
    {
      widgetId: 'data_exit.injection.custom-field-privacy-identifier',
      priority: 40,
    },
  ],
  'menu:sidebar:settings': [
    {
      widgetId: 'data_exit.injection.subject-export-menu',
      priority: 40,
    },
  ],
}

export default injectionTable
