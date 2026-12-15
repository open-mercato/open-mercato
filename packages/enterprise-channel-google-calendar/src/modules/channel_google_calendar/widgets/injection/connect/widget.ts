import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import ConnectGoogleCalendarWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'channel_google_calendar.injection.connect',
    title: 'Connect Google Calendar',
    description: 'Starts the per-user Google Calendar OAuth connection flow.',
    features: ['communication_channels.connect_user_channel'],
    priority: 115,
    enabled: true,
  },
  Widget: ConnectGoogleCalendarWidget,
}

export default widget
