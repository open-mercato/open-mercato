import type { ScheduleLinkTypeWidget } from '@open-mercato/core/modules/customers/components/detail/schedule/linkTypes'

const widget: ScheduleLinkTypeWidget = {
  metadata: {
    id: 'sales.injection.schedule-order-link',
    title: 'Schedule order link',
    features: ['sales.orders.view'],
    requiredModules: ['customers'],
  },
  Widget: () => null,
  linkTypes: [],
  linkHrefs: {
    'sales:order': (entity) => `/backend/sales/orders/${encodeURIComponent(entity.id)}`,
  },
}

export default widget
