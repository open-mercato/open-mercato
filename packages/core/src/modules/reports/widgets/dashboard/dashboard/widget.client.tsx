"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { EmbedCard } from '../../injection/record-embed-host/widget.client'
import { ReportWidgetSettingsForm } from '../report/widget.client'
import { settingsToBindings } from '../report/config'
import {
  DEFAULT_DASHBOARD_WIDGET_SETTINGS,
  HOME_DASHBOARD_ROW_HEIGHT,
  hydrateDashboardWidgetSettings,
  type DashboardWidgetSettings,
} from './config'

const ReportDashboardHomeWidget: React.FC<DashboardWidgetComponentProps<DashboardWidgetSettings>> = ({
  mode,
  settings = DEFAULT_DASHBOARD_WIDGET_SETTINGS,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateDashboardWidgetSettings(settings), [settings])
  const bindings = React.useMemo(() => settingsToBindings(hydrated), [hydrated])

  if (mode === 'settings') {
    return (
      <ReportWidgetSettingsForm
        settings={hydrated}
        lockedType="dashboard"
        onChange={(next) => onSettingsChange(hydrateDashboardWidgetSettings(next))}
      />
    )
  }

  if (!hydrated.artifactId) {
    return (
      <p className="text-sm text-muted-foreground">
        {t('reports.dashboardWidget.dashboardEmpty', 'Pick a report dashboard in this widget\'s settings.')}
      </p>
    )
  }

  return (
    <div data-testid="reports-home-dashboard-widget">
      <EmbedCard
        bare
        artifactType="dashboard"
        artifactId={hydrated.artifactId}
        paramBindings={bindings}
        displayTitle={hydrated.title.trim() || null}
        hostData={null}
        refreshToken={refreshToken}
        onRunningChange={onRefreshStateChange}
        dashboardRowHeight={HOME_DASHBOARD_ROW_HEIGHT}
      />
    </div>
  )
}

export default ReportDashboardHomeWidget
