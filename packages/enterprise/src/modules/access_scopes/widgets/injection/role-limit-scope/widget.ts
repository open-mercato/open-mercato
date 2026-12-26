import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import RoleLimitScopeWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'access_scopes.injection.role-limit-scope',
    title: 'Role access scope',
    description: 'Sets the default companies, access level and the replaces general scope flag of a role.',
    features: ['access_scopes.grants.view'],
    priority: 100,
    enabled: true,
  },
  Widget: RoleLimitScopeWidget,
}

export default widget
