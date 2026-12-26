import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'

export const injectionTable: ModuleInjectionTable = {
  'crud-form:auth.user': [
    {
      widgetId: 'access_scopes.injection.user-limit-scope',
      kind: 'group',
      column: 1,
      groupLabel: 'access_scopes.limitScope.groupTitle',
      priority: 100,
    },
    {
      widgetId: 'access_scopes.injection.user-reporting-line',
      kind: 'group',
      column: 1,
      groupLabel: 'access_scopes.reportingLine.groupTitle',
      priority: 90,
    },
  ],
  'crud-form:auth.role': [
    {
      widgetId: 'access_scopes.injection.role-limit-scope',
      kind: 'group',
      column: 1,
      groupLabel: 'access_scopes.limitScope.groupTitle',
      priority: 100,
    },
  ],
  'detail:customers.deal:header': [
    {
      widgetId: 'access_scopes.injection.deal-share-action',
      priority: 60,
    },
    {
      widgetId: 'access_scopes.injection.deal-field-reveal',
      priority: 55,
    },
  ],
  'crud-form:customers.deal:fields': [
    {
      widgetId: 'access_scopes.injection.deal-keep-shares',
      priority: 50,
    },
  ],
  'data-table:customers.deals.list:filters': [
    {
      widgetId: 'access_scopes.injection.deal-quick-filters',
      priority: 40,
    },
  ],
}

export default injectionTable
