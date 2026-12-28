import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateNotesSettings, type NotesSettings } from './config'
const NotesWidgetClient = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<NotesSettings> = {
  metadata: {
    id: 'example.dashboard.notes',
    visualization: 'text',
    title: 'Notes',
    description: 'Keep personal notes or reminders directly on the dashboard.',
    features: ['dashboards.view', 'example.widgets.notes'],
    defaultSize: 'md',
    defaultEnabled: true,
    defaultSettings: DEFAULT_SETTINGS,
  },
  Widget: NotesWidgetClient,
  hydrateSettings: hydrateNotesSettings,
  dehydrateSettings: (value) => ({ text: value.text }),
}

export default widget
