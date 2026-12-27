import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import OrderCarrierShipmentsWidget from './widget.client'

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'shipping_carriers.injection.order-carrier-shipments',
    title: 'Carrier shipments',
    priority: 40,
  },
  Widget: OrderCarrierShipmentsWidget,
}

export default widget
