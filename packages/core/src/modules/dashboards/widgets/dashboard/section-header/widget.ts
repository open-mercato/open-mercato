import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type SectionHeaderSettings } from './config'

const SectionHeaderWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<SectionHeaderSettings> = {
  metadata: {
    id: 'dashboards.layout.sectionHeader',
    title: 'Section header',
    description: 'Group widgets under a titled section of the dashboard',
    features: ['dashboards.view'],
    defaultSize: 'full',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['layout'],
    category: 'layout',
    icon: 'list',
    hideCardHeader: true,
    chromelessCard: true,
    supportsMultipleInstances: true,
  },
  Widget: SectionHeaderWidget,
  hydrateSettings,
  dehydrateSettings: (settings) => ({
    title: settings.title,
    description: settings.description,
  }),
}

export default widget
