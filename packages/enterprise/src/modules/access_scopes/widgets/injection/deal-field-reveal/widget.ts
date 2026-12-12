import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import DealFieldRevealWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'access_scopes.injection.deal-field-reveal',
    title: 'Reveal protected deal fields',
    description: 'Adds a Protected fields action to the deal detail header when field policies mask or hide values; it reveals a chosen value on demand (audited).',
    features: ['customers.deals.view'],
    requiredModules: ['customers'],
    priority: 55,
    enabled: true,
  },
  Widget: DealFieldRevealWidget,
}

export default widget
