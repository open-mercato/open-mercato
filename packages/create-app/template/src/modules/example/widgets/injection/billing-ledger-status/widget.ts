import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import BillingLedgerStatusWidget from './widget.client'

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'example.injection.billing-ledger-status',
    title: 'Ledger posting (example)',
    requiredModules: ['sales'],
    features: ['example.view'],
    priority: 40,
  },
  Widget: BillingLedgerStatusWidget,
}

export default widget
