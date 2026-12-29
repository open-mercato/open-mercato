import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import OrderWatchWidget, { type BriefWatchContext } from './widget.client'

const widget: InjectionWidgetModule<BriefWatchContext> = {
  metadata: {
    id: 'sales.injection.order-watch',
    title: 'Order watch',
    features: ['sales.orders.view'],
    requiredModules: ['dashboards', 'perspectives'],
  },
  Widget: OrderWatchWidget,
}

export default widget
