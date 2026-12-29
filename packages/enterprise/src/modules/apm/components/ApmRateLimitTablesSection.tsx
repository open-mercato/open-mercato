"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { HelpTip } from '@open-mercato/ui/backend/HelpTip'
import { TopNTable, type TopNTableColumn } from '@open-mercato/ui/backend/charts'
import { Button } from '@open-mercato/ui/primitives/button'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { ApmRateLimitsResponse } from '../lib/rateLimitHealth'
import type { ApmRateLimitsFilters } from '../lib/storage/types'
import { formatCompactNumber, formatPct, truncateTenantUuid } from './apmFormatters'
import { sortRateLimitRoutes, type RlRouteSortKey } from './apmRateLimitFormatters'

type OffenderRow = ApmRateLimitsResponse['topOffenders'][number]
type RouteRow = ApmRateLimitsResponse['topRoutes'][number]
type TenantRow = ApmRateLimitsResponse['byTenant']['items'][number]

export type ApmRateLimitTablesSectionProps = {
  offendersFilterScope: ApmRateLimitsResponse['offendersFilterScope']
  topOffenders: ApmRateLimitsResponse['topOffenders']
  topRoutes: ApmRateLimitsResponse['topRoutes']
  byTenant: ApmRateLimitsResponse['byTenant']
  onApplyFilter: (patch: Partial<ApmRateLimitsFilters>) => void
}

function render503Count(val: unknown): React.ReactNode {
  const count = typeof val === 'number' ? val : 0
  return count > 0 ? (
    <StatusBadge variant="error">{formatCompactNumber(count)}</StatusBadge>
  ) : (
    <span className="tabular-nums text-muted-foreground">0</span>
  )
}

function renderCompactCount(val: unknown): React.ReactNode {
  return <span className="tabular-nums">{formatCompactNumber(typeof val === 'number' ? val : 0)}</span>
}

export function ApmRateLimitTablesSection({
  offendersFilterScope,
  topOffenders,
  topRoutes,
  byTenant,
  onApplyFilter,
}: ApmRateLimitTablesSectionProps) {
  const t = useT()
  const [routeSort, setRouteSort] = React.useState<RlRouteSortKey>('total')

  const sortedRoutes = React.useMemo(
    () => sortRateLimitRoutes(topRoutes, routeSort),
    [topRoutes, routeSort],
  )

  const renderDrillButton = React.useCallback(
    (label: React.ReactNode, patch: Partial<ApmRateLimitsFilters>, mono = true) => (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={mono ? 'h-auto px-1.5 py-0.5 font-mono text-xs' : 'h-auto px-1.5 py-0.5 text-xs'}
        onClick={() => onApplyFilter(patch)}
      >
        {label}
      </Button>
    ),
    [onApplyFilter],
  )

  const offenderColumns = React.useMemo<TopNTableColumn<OffenderRow>[]>(
    () => [
      {
        key: 'clientHash',
        header: t('apm.rateLimits.tables.col.clientHash', 'Client Hash'),
        formatter: (_val, row) =>
          row.clientHash === '__tail__' ? (
            <span className="text-xs italic text-muted-foreground">
              {t('apm.rateLimits.tables.tailRow', 'Other clients (tail)')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <span className="font-mono text-xs">{row.clientHash}</span>
              <StatusBadge variant="neutral">
                {t(`apm.rateLimits.clientKind.${row.clientKind}`, row.clientKind)}
              </StatusBadge>
            </span>
          ),
      },
      {
        key: 'clientHint',
        header: t('apm.rateLimits.tables.col.clientHint', 'Network / Class Hint'),
        formatter: (_val, row) => <span className="font-mono text-xs text-muted-foreground">{row.clientHint ?? '—'}</span>,
      },
      {
        key: 'topRouteKey',
        header: t('apm.rateLimits.tables.col.topRoute', 'Top Route'),
        formatter: (_val, row) =>
          row.topRouteKey === '__tail__' ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            renderDrillButton(row.topRouteKey, { routeKey: row.topRouteKey })
          ),
      },
      {
        key: 'topPolicyKey',
        header: t('apm.rateLimits.tables.col.topPolicy', 'Top Policy'),
        formatter: (_val, row) =>
          row.topPolicyKey === '__tail__' ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            renderDrillButton(row.topPolicyKey, { policyKey: row.topPolicyKey })
          ),
      },
      {
        key: 'tenantId',
        header: t('apm.rateLimits.tables.col.tenantOrg', 'Tenant / Org'),
        formatter: (_val, row) => {
          if (row.tenantId === '__unscoped__') {
            return <span className="text-xs text-muted-foreground">{t('apm.tables.tenantUnscoped', 'Unscoped')}</span>
          }
          if (row.tenantId === '__other__') {
            return <span className="text-xs text-muted-foreground">{t('apm.tables.tenantOther', 'Other tenants')}</span>
          }
          return <span className="text-xs">{row.tenantName ?? <span className="font-mono">{truncateTenantUuid(row.tenantId)}</span>}</span>
        },
      },
      { key: 'limited429', header: t('apm.rateLimits.tables.col.limited429', '429s'), align: 'right', formatter: renderCompactCount },
      { key: 'failClosed503', header: t('apm.rateLimits.tables.col.failClosed503', '503s'), align: 'right', formatter: render503Count },
      {
        key: 'sharePct',
        header: t('apm.rateLimits.tables.col.sharePct', 'Share %'),
        align: 'right',
        formatter: (val, row) => (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <span>{formatPct(typeof val === 'number' ? val : 0, 1)}</span>
            {row.estError > 0 ? <span className="text-xs text-muted-foreground">±{formatCompactNumber(row.estError)}</span> : null}
          </span>
        ),
      },
    ],
    [renderDrillButton, t],
  )

  const routeColumns = React.useMemo<TopNTableColumn<RouteRow>[]>(
    () => [
      {
        key: 'routeKey',
        header: t('apm.rateLimits.tables.col.route', 'Route'),
        formatter: (_val, row) => renderDrillButton(row.routeKey, { routeKey: row.routeKey }),
      },
      {
        key: 'policyKey',
        header: t('apm.rateLimits.tables.col.policy', 'Policy'),
        formatter: (_val, row) => renderDrillButton(row.policyKey, { policyKey: row.policyKey }),
      },
      {
        key: 'source',
        header: t('apm.rateLimits.tables.col.source', 'Source'),
        formatter: (_val, row) => <StatusBadge variant="neutral">{t(`apm.rateLimits.source.${row.source}`, row.source)}</StatusBadge>,
      },
      { key: 'limited429', header: t('apm.rateLimits.tables.col.limited429', '429s'), align: 'right', formatter: renderCompactCount },
      { key: 'failClosed503', header: t('apm.rateLimits.tables.col.failClosed503', '503s'), align: 'right', formatter: render503Count },
      { key: 'estimatedDistinctClients', header: t('apm.rateLimits.tables.col.clients', 'Est. Clients'), align: 'right', formatter: renderCompactCount },
      {
        key: 'sharePct',
        header: t('apm.rateLimits.tables.col.sharePct', 'Share %'),
        align: 'right',
        formatter: (val) => <span className="tabular-nums">{formatPct(typeof val === 'number' ? val : 0, 1)}</span>,
      },
    ],
    [renderDrillButton, t],
  )

  const tenantColumns = React.useMemo<TopNTableColumn<TenantRow>[]>(
    () => [
      {
        key: 'tenantId',
        header: t('apm.tables.col.tenant', 'Tenant'),
        formatter: (_val, row) =>
          renderDrillButton(
            row.tenantName ?? <span className="font-mono">{truncateTenantUuid(row.tenantId)}</span>,
            { tenantId: row.tenantId },
            false,
          ),
      },
      { key: 'limited429', header: t('apm.rateLimits.tables.col.limited429', '429s'), align: 'right', formatter: renderCompactCount },
      { key: 'failClosed503', header: t('apm.rateLimits.tables.col.failClosed503', '503s'), align: 'right', formatter: render503Count },
      {
        key: 'affectedRoutes',
        header: t('apm.rateLimits.tables.col.affectedRoutes', 'Routes'),
        align: 'right',
        formatter: (val) => <span className="tabular-nums">{String(val ?? 0)}</span>,
      },
      { key: 'estimatedDistinctClients', header: t('apm.rateLimits.tables.col.clients', 'Est. Clients'), align: 'right', formatter: renderCompactCount },
    ],
    [renderDrillButton, t],
  )

  return (
    <div className="space-y-4">
      <section className="rounded-lg border bg-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h2 className="text-base font-medium text-card-foreground">
              {t('apm.rateLimits.tables.offendersTitle', 'Top Offenders (Hashed Client Identifiers)')}
            </h2>
            <HelpTip
              title={t('apm.rateLimits.privacyHelp.title', 'Privacy-safe hashed identifiers')}
              body={t(
                'apm.rateLimits.privacyHelp.body',
                'Raw IP addresses, emails, and API keys are never persisted. Client identifiers are hashed in-process with an installation-scoped HMAC secret kept outside the APM database.',
              )}
            />
          </div>
          {offendersFilterScope === 'primary_match_only' ? (
            <span className="text-xs text-muted-foreground">
              {t('apm.rateLimits.tables.primaryMatchCaption', 'Filtered to offenders whose primary overrun matches the active filter.')}
            </span>
          ) : null}
        </div>
        <TopNTable
          bare
          data={topOffenders}
          columns={offenderColumns}
          emptyMessage={t('apm.rateLimits.tables.offendersEmpty', 'No hashed offenders recorded for this window.')}
        />
      </section>

      <section className="rounded-lg border bg-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-medium text-card-foreground">
              {t('apm.rateLimits.tables.routesTitle', 'Affected Routes & Policies')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t('apm.rateLimits.tables.routesSubtitle', 'Select a route or policy cell to filter this view.')}
            </p>
          </div>
          <SegmentedControl
            size="sm"
            value={routeSort}
            onValueChange={(next) => setRouteSort(next as RlRouteSortKey)}
            aria-label={t('apm.rateLimits.tables.sortLabel', 'Sort affected routes')}
          >
            <SegmentedControlItem value="total">{t('apm.rateLimits.tables.sort.total', 'Total')}</SegmentedControlItem>
            <SegmentedControlItem value="503">{t('apm.rateLimits.tables.sort.503', '503s')}</SegmentedControlItem>
            <SegmentedControlItem value="clients">{t('apm.rateLimits.tables.sort.clients', 'Clients')}</SegmentedControlItem>
          </SegmentedControl>
        </div>
        <TopNTable
          bare
          data={sortedRoutes}
          columns={routeColumns}
          emptyMessage={t('apm.rateLimits.tables.routesEmpty', 'No affected routes recorded for this window.')}
        />
      </section>

      {!byTenant.hidden ? (
        <section className="rounded-lg border bg-card p-4 space-y-3">
          <div>
            <h2 className="text-base font-medium text-card-foreground">
              {t('apm.rateLimits.tables.tenantsTitle', 'Tenant & Organization Breakdown')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t('apm.rateLimits.tables.tenantsSubtitle', 'Select a tenant cell to inspect tenant-scoped overruns.')}
            </p>
          </div>
          <TopNTable
            bare
            data={byTenant.items}
            columns={tenantColumns}
            emptyMessage={t('apm.rateLimits.tables.tenantsEmpty', 'No tenant-scoped overruns recorded for this window.')}
          />
        </section>
      ) : null}
    </div>
  )
}

export default ApmRateLimitTablesSection
