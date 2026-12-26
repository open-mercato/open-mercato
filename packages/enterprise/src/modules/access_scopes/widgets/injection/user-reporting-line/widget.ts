import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import UserReportingLineWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'access_scopes.injection.user-reporting-line',
    title: 'User reporting line',
    description: 'Shows and sets the manager of a user and lists the direct reports used by subordinate visibility rules.',
    features: ['access_scopes.hierarchy.view'],
    priority: 90,
    enabled: true,
  },
  Widget: UserReportingLineWidget,
}

export default widget
