import type { InjectionFilterWidget } from '@open-mercato/shared/modules/widgets/injection'
import { ACCESS_SCOPE_QUICK_FILTER_PARAM } from '../../../lib/quickFilterViews'

const widget: InjectionFilterWidget = {
  metadata: {
    id: 'access_scopes.injection.deal-quick-filters',
    features: ['customers.deals.view'],
    requiredModules: ['customers'],
    priority: 40,
  },
  filters: [
    {
      id: ACCESS_SCOPE_QUICK_FILTER_PARAM,
      label: 'access_scopes.quickFilters.label',
      type: 'select',
      strategy: 'server',
      queryParam: ACCESS_SCOPE_QUICK_FILTER_PARAM,
      options: [
        { value: 'mine', label: 'access_scopes.quickFilters.mine' },
        { value: 'team', label: 'access_scopes.quickFilters.team' },
        { value: 'reports', label: 'access_scopes.quickFilters.reports' },
        { value: 'shared', label: 'access_scopes.quickFilters.shared' },
        { value: 'unassigned', label: 'access_scopes.quickFilters.unassigned' },
      ],
    },
  ],
}

export default widget
