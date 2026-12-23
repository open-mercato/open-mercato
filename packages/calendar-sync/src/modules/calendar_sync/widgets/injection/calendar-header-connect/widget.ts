import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CalendarHeaderConnectWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'calendar_sync.injection.calendar-header-connect',
    title: 'Connect calendar header action',
    description: 'Links eligible users from the CRM calendar header to Profile → Calendar Hub.',
    features: ['calendar_sync.connect'],
    priority: 100,
    enabled: true,
  },
  Widget: CalendarHeaderConnectWidget,
}

export default widget
