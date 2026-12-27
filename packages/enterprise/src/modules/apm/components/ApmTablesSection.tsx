"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { TopNTable, type TopNTableColumn } from '@open-mercato/ui/backend/charts'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type {
  ApmEndpointItem,
  ApmInstanceItem,
  ApmReplicaKpi,
  ApmTenantHealthItem,
} from '../lib/health'
import {
  formatCompactNumber,
  formatMs,
  formatPct,
  INSTANCE_STATUS_MAP,
  sortEndpoints,
  truncateTenantUuid,
  type EndpointSortKey,
} from './apmFormatters'

export type ApmTablesSectionProps = {
  paused: boolean
  critical5xxPct?: number
  instances: ApmInstanceItem[]
  replicas: ApmReplicaKpi[]
  topEndpoints: ApmEndpointItem[]
  tenantHealth: {
    hidden: boolean
    items: ApmTenantHealthItem[]
  }
}

export function ApmTablesSection({
  paused,
  critical5xxPct = 1,
  instances,
  replicas,
  topEndpoints,
  tenantHealth,
}: ApmTablesSectionProps) {
  const t = useT()
  const [sortBy, setSortBy] = React.useState<EndpointSortKey>('p95')

  const sortedEndpoints = React.useMemo(
    () => sortEndpoints(topEndpoints, sortBy),
    [topEndpoints, sortBy],
  )

  const endpointColumns = React.useMemo<TopNTableColumn<ApmEndpointItem>[]>(
    () => [
      {
        key: 'routeKey',
        header: t('apm.tables.col.route', 'Endpoint'),
        formatter: (value) => <span className="font-mono text-xs">{String(value ?? '')}</span>,
      },
      {
        key: 'reqCount',
        header: t('apm.tables.col.requests', 'Requests'),
        align: 'right',
        formatter: (value) => (
          <span className="tabular-nums">{formatCompactNumber(typeof value === 'number' ? value : null)}</span>
        ),
      },
      {
        key: 'p95Ms',
        header: t('apm.tables.col.p95', 'p95'),
        align: 'right',
        formatter: (value, row) => (
          <span className="inline-flex items-center gap-1.5 tabular-nums">
            <span>{formatMs(typeof value === 'number' ? value : null)}</span>
            {row.lowConfidence ? (
              <StatusBadge variant="neutral">
                {t('apm.statusBadge.lowConfidence', 'Low confidence')}
              </StatusBadge>
            ) : null}
          </span>
        ),
      },
      {
        key: 'err5xxRate',
        header: t('apm.tables.col.err5xx', '5xx %'),
        align: 'right',
        formatter: (value) => {
          const rate = typeof value === 'number' ? value : 0
          return (
            <StatusBadge variant={paused ? 'neutral' : rate >= critical5xxPct ? 'error' : rate > 0 ? 'warning' : 'success'}>
              {formatPct(rate)}
            </StatusBadge>
          )
        },
      },
      {
        key: 'conflict409Count',
        header: t('apm.tables.col.conflicts409', '409'),
        align: 'right',
        formatter: (value) => <span className="tabular-nums">{String(value ?? 0)}</span>,
      },
      {
        key: 'sloCompliancePct',
        header: t('apm.tables.col.slo', 'SLO %'),
        align: 'right',
        formatter: (value) => (
          <span className="tabular-nums">{formatPct(typeof value === 'number' ? value : null, 1)}</span>
        ),
      },
    ],
    [critical5xxPct, paused, t],
  )

  const tenantColumns = React.useMemo<TopNTableColumn<ApmTenantHealthItem>[]>(
    () => [
      {
        key: 'tenantId',
        header: t('apm.tables.col.tenant', 'Tenant'),
        formatter: (_value, row) => {
          if (row.tenantId === '__unscoped__') return t('apm.tables.tenantUnscoped', 'Unscoped')
          if (row.tenantId === '__other__') return t('apm.tables.tenantOther', 'Other tenants')
          return row.tenantName ?? <span className="font-mono text-xs">{truncateTenantUuid(row.tenantId)}</span>
        },
      },
      {
        key: 'reqCount',
        header: t('apm.tables.col.requests', 'Requests'),
        align: 'right',
        formatter: (value) => (
          <span className="tabular-nums">{formatCompactNumber(typeof value === 'number' ? value : null)}</span>
        ),
      },
      {
        key: 'p95Ms',
        header: t('apm.tables.col.p95', 'p95'),
        align: 'right',
        formatter: (value) => (
          <span className="tabular-nums">{formatMs(typeof value === 'number' ? value : null)}</span>
        ),
      },
      {
        key: 'err5xxRate',
        header: t('apm.tables.col.err5xx', '5xx %'),
        align: 'right',
        formatter: (value) => {
          const rate = typeof value === 'number' ? value : 0
          return (
            <StatusBadge variant={paused ? 'neutral' : rate >= critical5xxPct ? 'error' : rate > 0 ? 'warning' : 'success'}>
              {formatPct(rate)}
            </StatusBadge>
          )
        },
      },
      {
        key: 'sloCompliancePct',
        header: t('apm.tables.col.slo', 'SLO %'),
        align: 'right',
        formatter: (value) => (
          <span className="tabular-nums">{formatPct(typeof value === 'number' ? value : null, 1)}</span>
        ),
      },
      {
        key: 'queueJobs',
        header: t('apm.tables.col.queueJobs', 'Jobs'),
        align: 'right',
        formatter: (value) => (
          <span className="tabular-nums">{formatCompactNumber(typeof value === 'number' ? value : null)}</span>
        ),
      },
      {
        key: 'queueFailed',
        header: t('apm.tables.col.queueFailed', 'Failed jobs'),
        align: 'right',
        formatter: (value) => <span className="tabular-nums">{String(value ?? 0)}</span>,
      },
    ],
    [critical5xxPct, paused, t],
  )

  return (
    <div className="space-y-4">
      <div className="rounded-lg border bg-card p-4">
        <h2 className="mb-3 text-base font-medium text-card-foreground">
          {t('apm.cluster.title', 'Instances & Read Replicas')}
        </h2>
        {instances.length === 0 && replicas.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('apm.cluster.empty', 'No active or recent instances reported in the last 15 minutes.')}
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {instances.map((inst) => (
              <div
                key={inst.instanceId}
                className="inline-flex items-center gap-2 rounded-md border bg-background px-2.5 py-1.5 text-xs"
              >
                <StatusBadge variant={paused ? 'neutral' : INSTANCE_STATUS_MAP[inst.status]} dot>
                  {t(`apm.cluster.instanceStatus.${inst.status}`, inst.status)}
                </StatusBadge>
                <span className="font-mono text-foreground">{inst.hostname}</span>
                <span className="text-muted-foreground">({inst.role})</span>
              </div>
            ))}
            {replicas.map((rep) => (
              <div
                key={rep.pool}
                className="inline-flex items-center gap-2 rounded-md border bg-background px-2.5 py-1.5 text-xs"
              >
                <StatusBadge variant={paused ? 'neutral' : rep.healthy ? 'success' : 'error'} dot>
                  {rep.healthy
                    ? t('apm.cluster.replicaHealthy', 'Healthy')
                    : t('apm.cluster.replicaUnhealthy', 'Unhealthy')}
                </StatusBadge>
                <span className="font-mono text-foreground">{rep.pool}</span>
                {rep.lagMs !== null ? (
                  <span className="text-muted-foreground tabular-nums">
                    {t('apm.cluster.replicaLag', '{{lag}} ms lag', { lag: String(Math.round(rep.lagMs)) })}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-lg border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-medium text-card-foreground">
            {t('apm.tables.endpointsTitle', 'Top 10 Endpoints')}
          </h2>
          <SegmentedControl
            size="sm"
            value={sortBy}
            onValueChange={(value) => setSortBy(value as EndpointSortKey)}
            aria-label={t('apm.tables.sortLabel', 'Sort endpoints by')}
          >
            <SegmentedControlItem value="p95">{t('apm.tables.sort.p95', 'p95')}</SegmentedControlItem>
            <SegmentedControlItem value="impact">{t('apm.tables.sort.impact', 'Impact')}</SegmentedControlItem>
            <SegmentedControlItem value="5xx">{t('apm.tables.sort.5xx', '5xx %')}</SegmentedControlItem>
          </SegmentedControl>
        </div>
        <TopNTable
          bare
          data={sortedEndpoints}
          columns={endpointColumns}
          emptyMessage={t('apm.tables.endpointsEmpty', 'No endpoint traffic recorded in this window.')}
        />
      </div>

      {!tenantHealth.hidden ? (
        <div className="rounded-lg border bg-card p-4">
          <h2 className="mb-3 text-base font-medium text-card-foreground">
            {t('apm.tables.tenantsTitle', 'Tenant Health')}
          </h2>
          <TopNTable
            bare
            data={tenantHealth.items}
            columns={tenantColumns}
            emptyMessage={t('apm.tables.tenantsEmpty', 'No multi-tenant activity recorded in this window.')}
          />
        </div>
      ) : null}
    </div>
  )
}

export default ApmTablesSection
