"use client"

import * as React from 'react'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatBytesDecimal, formatEstimatedRowsDecimal } from './formatters'
import type { DatabaseUsageOverviewDto } from './types'

export interface UsageKpiSummaryProps {
  overview: DatabaseUsageOverviewDto
}

export function UsageKpiSummary({ overview }: UsageKpiSummaryProps) {
  const t = useT()
  const locale = useLocale()

  return (
    <section className="grid grid-cols-1 gap-3 md:grid-cols-3">
      <KpiCard
        title={t('database_usage.kpi.databaseSizeTitle', 'PostgreSQL database size')}
        value={1}
        formatValue={() => formatBytesDecimal(overview.databaseBytes, locale)}
        footer={
          <span className="text-xs text-muted-foreground">
            {t(
              'database_usage.kpi.databaseSizeFooter',
              'Full current database only; excludes cluster disk, WAL, backups, and object storage.',
            )}
          </span>
        }
      />
      <KpiCard
        title={t('database_usage.kpi.trackedBytesTitle', 'Tracked module bytes')}
        value={1}
        formatValue={() => formatBytesDecimal(overview.trackedBytes, locale)}
        footer={
          <span className="text-xs text-muted-foreground">
            {t(
              'database_usage.kpi.trackedBytesFooter',
              '{entities} enabled ORM entities ({nodes} physical tables/partitions).',
              {
                entities: overview.coverage.attributedEntityCount,
                nodes: overview.coverage.physicalNodeCount,
              },
            )}
          </span>
        }
      />
      <KpiCard
        title={t('database_usage.kpi.trackedRowsTitle', 'Tracked estimated records')}
        value={overview.trackedEstimatedRows !== null ? 1 : null}
        formatValue={() => formatEstimatedRowsDecimal(overview.trackedEstimatedRows, locale)}
        footer={
          <span className="text-xs text-muted-foreground">
            {t(
              'database_usage.kpi.trackedRowsFooter',
              'PostgreSQL planner/statistics estimate across tracked relations; not an exact COUNT(*).',
            )}
          </span>
        }
      />
    </section>
  )
}
