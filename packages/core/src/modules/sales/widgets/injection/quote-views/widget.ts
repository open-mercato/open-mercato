import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import QuoteViewsWidget from './widget.client'

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'sales.injection.quote-views',
    title: 'Customer views',
    description: 'Customer views of the quote: visits, active time, scroll depth and print events',
    features: ['sales.quote_views.view'],
    priority: 40,
  },
  Widget: QuoteViewsWidget,
}

export default widget
