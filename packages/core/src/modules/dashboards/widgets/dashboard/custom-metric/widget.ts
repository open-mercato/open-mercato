import * as React from 'react'
import { lazyDashboardWidget, type DashboardWidgetModule, type DashboardWidgetSetupProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { DEFAULT_SETTINGS, hydrateSettings, type CustomMetricSettings } from './config'

const CustomMetricWidget = lazyDashboardWidget(() => import('./widget.client'))
const LazySetupWizard = React.lazy(() => import('./SetupWizard'))

function CustomMetricSetupWizard(props: DashboardWidgetSetupProps<CustomMetricSettings>) {
  return React.createElement(LazySetupWizard, props)
}

const widget: DashboardWidgetModule<CustomMetricSettings> = {
  metadata: {
    id: 'dashboards.analytics.customMetric',
    intent: {
      answers: ['Any metric, trend, breakdown or table that no ready-made widget covers.'],
      whenToUse: 'When the goal names a measure, field or grouping that no other widget provides; configure it from the analytics catalog.',
      whenNotToUse: 'When a ready-made widget already answers the question.',
      placement: 'middle',
    },
    title: 'Custom metric',
    description: 'Build a KPI or chart from any registered metric',
    features: ['dashboards.view', 'dashboards.catalog.view'],
    defaultSize: 'md',
    defaultEnabled: false,
    defaultSettings: DEFAULT_SETTINGS,
    tags: ['analytics', 'custom', 'chart'],
    category: 'analytics',
    icon: 'bar-chart-2',
    supportsRefresh: true,
    hideCardHeader: true,
    respectsDashboardDateRange: true,
    supportsMultipleInstances: true,
  },
  Widget: CustomMetricWidget,
  SetupWizard: CustomMetricSetupWizard,
  hydrateSettings,
  dehydrateSettings: (settings) => ({
    entityType: settings.entityType,
    metricField: settings.metricField,
    aggregate: settings.aggregate,
    groupByField: settings.groupByField,
    granularity: settings.granularity,
    limit: settings.limit,
    visualization: settings.visualization,
    title: settings.title,
    dateRangeMode: settings.dateRangeMode,
    dateRangePreset: settings.dateRangePreset,
  }),
}

export default widget
