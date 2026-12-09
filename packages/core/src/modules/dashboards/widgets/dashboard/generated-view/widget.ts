import { lazyDashboardWidget, type DashboardWidgetModule } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_GENERATED_SETTINGS, hydrateGeneratedSettings, type GeneratedViewSettings } from './config'

const GeneratedViewWidget = lazyDashboardWidget(() => import('./widget.client'))

const widget: DashboardWidgetModule<GeneratedViewSettings> = {
  metadata: {
    id: 'dashboards.generated',
    visualization: 'text',
    intent: {
      answers: ['Shows a canvas that was generated from a request in Ask mode.'],
      whenToUse: 'Never place it directly; it is created when a user saves an Ask canvas as a view.',
      whenNotToUse: 'Any composed view; use the ready-made widgets or the custom metric instead.',
      maxPerView: 1,
      placement: 'top',
    },
    title: 'Generated view',
    description: 'A canvas assembled from a request, saved as a view',
    features: ['dashboards.view', 'dashboards.catalog.view'],
    defaultSize: 'full',
    defaultEnabled: false,
    defaultSettings: DEFAULT_GENERATED_SETTINGS,
    tags: ['analytics', 'ai'],
    category: 'analytics',
    icon: 'sparkles',
    supportsRefresh: true,
    supportsMultipleInstances: true,
    hideCardHeader: true,
    chromelessCard: true,
    respectsDashboardDateRange: true,
  },
  Widget: GeneratedViewWidget,
  hydrateSettings: hydrateGeneratedSettings,
  dehydrateSettings: (settings) => ({ name: settings.name, goal: settings.goal, spec: settings.spec }),
}

export default widget
