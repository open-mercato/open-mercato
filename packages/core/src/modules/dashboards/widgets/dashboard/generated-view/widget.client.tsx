"use client"

import * as React from 'react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useDashboardCatalog } from '@open-mercato/ui/backend/dashboard/catalogContext'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useCustomMetricCatalog } from '../custom-metric/lib'
import { sanitizeGenerativeSpec } from '../../../lib/generative/validate'
import { hydrateGeneratedSettings, type GeneratedViewSettings } from './config'
import { GenerativeCanvas } from './registry'

/** Renders a saved Ask canvas inside the grid; the spec is re-checked against today's catalog so a removed field or widget degrades to a note instead of a broken view. */
function GeneratedViewWidgetClient({ settings, context, refreshToken }: DashboardWidgetComponentProps<GeneratedViewSettings>) {
  const t = useT()
  const hydrated = React.useMemo(() => hydrateGeneratedSettings(settings), [settings])
  const { catalog, loading } = useCustomMetricCatalog()
  const dashboardCatalog = useDashboardCatalog()
  const sanitized = React.useMemo(
    () => (hydrated.spec ? sanitizeGenerativeSpec(hydrated.spec, { entities: catalog, allowedWidgetIds: dashboardCatalog?.allowedWidgetIds ?? null }) : null),
    [catalog, dashboardCatalog?.allowedWidgetIds, hydrated.spec],
  )

  if (loading) return <div className="flex min-h-24 items-center justify-center"><Spinner className="size-4" /></div>
  if (!sanitized || !sanitized.spec.root) {
    return <EmptyState size="sm" title={t('dashboards.widgets.generated.emptyTitle')} description={t('dashboards.widgets.generated.emptyDescription')} />
  }
  return (
    <div className="space-y-4">
      <GenerativeCanvas hideRootHeading spec={sanitized.spec} context={context} refreshToken={refreshToken} />
      {sanitized.notes.length > 0 ? (
        <p className="text-xs text-muted-foreground">{t('dashboards.widgets.generated.adjusted', { count: sanitized.notes.length })}</p>
      ) : null}
    </div>
  )
}

export default GeneratedViewWidgetClient
