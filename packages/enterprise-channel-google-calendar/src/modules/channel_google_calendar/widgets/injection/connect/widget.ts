import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import ConnectGoogleCalendarWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'channel_google_calendar.injection.connect',
    title: 'Connect Google Calendar',
    description: 'Consent and authorization action for Google Workspace / Google Calendar in Calendar Hub.',
    features: ['calendar_sync.connect'],
    priority: 100,
    enabled: true,
  },
  Widget: ConnectGoogleCalendarWidget,
}

export default widget
