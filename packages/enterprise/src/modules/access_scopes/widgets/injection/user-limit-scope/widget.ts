import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import UserLimitScopeWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'access_scopes.injection.user-limit-scope',
    title: 'User access scope',
    description: 'Limits the companies and features of each role assignment of a user, plus user scoped grants.',
    features: ['access_scopes.grants.view'],
    priority: 100,
    enabled: true,
  },
  Widget: UserLimitScopeWidget,
}

export default widget
