"use client"

/**
 * Model price catalog for the tenant: the price version every model is costed
 * with right now (override > deployment env > LiteLLM > models.dev > built-in
 * snapshot), whether a connected provider serves the model, and how the
 * tenant's agents used it in the last 30 days. Overrides are append-only price
 * versions, so this screen never edits a row in place.
 */

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { CloudDownload, Plus, RotateCw, Scale, Star, TriangleAlert, PlugZap } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { formatCost } from '../../../components/types'
import { PriceDetailDrawer } from './PriceDetailDrawer'
import { PriceOverrideDrawer, type OverridePrefill } from './PriceOverrideDrawer'
import { DISCREPANCIES_URL, PriceDiscrepanciesDrawer } from './PriceDiscrepanciesDrawer'
import { TenantWideReadOnlyNotice } from '../../../components/TenantWideReadOnlyNotice'
import { SOURCE_TAG_VARIANT, formatRate, formatTokens, type CatalogItemView, type CatalogResponse } from './pricingView'

const CATALOG_URL = '/api/agent_orchestrator/pricing/models'
const SYNC_URL = '/api/agent_orchestrator/pricing/sync'
const WATCHED_URL = '/api/agent_orchestrator/pricing/watched'

type SyncQueued = { queued: boolean; skipped: boolean }
type Scope = 'tracked' | 'used' | 'available' | 'all'
type CatalogLoadOptions = { refresh?: boolean; retiredModelKey?: string }

export default function ModelPricingPage() {
  const t = useT()
  const locale = useLocale()
  const chrome = useBackendChrome()
  const canManage = hasFeature(chrome.payload?.grantedFeatures ?? [], 'agent_orchestrator.pricing.manage')
  const [data, setData] = React.useState<CatalogResponse | null>(null)
  const lacksTenantWideAuthority = canManage && data?.canWriteOverrides === false
  const canManageOverrides = canManage && data != null && !lacksTenantWideAuthority
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState('')
  const [scope, setScope] = React.useState<Scope>('tracked')
  const [provider, setProvider] = React.useState<string>('all')
  const [selected, setSelected] = React.useState<CatalogItemView | null>(null)
  const [overrideOpen, setOverrideOpen] = React.useState(false)
  const [prefill, setPrefill] = React.useState<OverridePrefill | null>(null)
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(20)
  const [openDiscrepancies, setOpenDiscrepancies] = React.useState(0)
  const [discrepanciesOpen, setDiscrepanciesOpen] = React.useState(false)
  const [syncing, setSyncing] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'agent_orchestrator.pricing.catalog',
  })

  const loadDiscrepancyCount = React.useCallback(async () => {
    const call = await apiCall<{ openCount?: number }>(`${DISCREPANCIES_URL}?status=open&limit=1`)
    setOpenDiscrepancies(call.ok ? call.result?.openCount ?? 0 : 0)
  }, [])

  const [debouncedQuery, setDebouncedQuery] = React.useState('')
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 300)
    return () => clearTimeout(timer)
  }, [query])

  const catalogSequence = React.useRef(0)
  const load = React.useCallback(async ({ refresh, retiredModelKey }: CatalogLoadOptions = {}) => {
    const sequence = ++catalogSequence.current
    setLoading(true)
    const params = new URLSearchParams({ scope, page: String(page), pageSize: String(pageSize) })
    if (debouncedQuery) params.set('q', debouncedQuery)
    if (provider !== 'all') params.set('provider', provider)
    if (refresh) params.set('refresh', 'true')
    const call = await apiCall<CatalogResponse>(`${CATALOG_URL}?${params.toString()}`).catch(() => null)
    if (sequence !== catalogSequence.current) return
    const refreshed = call?.ok ? call.result : null
    if (refreshed) {
      setData(refreshed)
      setSelected((current) => current ? refreshed.items?.find((entry) => entry.key === current.key) ?? null : null)
      setError(null)
    } else {
      setError(t('agent_orchestrator.pricing.loadError'))
      if (retiredModelKey) setSelected((current) => current?.key === retiredModelKey ? null : current)
    }
    setLoading(false)
  }, [t, scope, page, pageSize, debouncedQuery, provider])

  const currentLoad = React.useRef<typeof load | null>(null)
  React.useLayoutEffect(() => {
    currentLoad.current = load
    return () => {
      currentLoad.current = null
      catalogSequence.current += 1
    }
  }, [load])
  React.useEffect(() => { void load() }, [load])
  React.useEffect(() => { void loadDiscrepancyCount() }, [loadDiscrepancyCount])

  const syncNow = React.useCallback(async () => {
    setSyncing(true)
    try {
      const outcome = await runMutation({
        operation: async () => (await apiCallOrThrow<SyncQueued>(SYNC_URL, { method: 'POST' })).result,
        context: { contextId: 'agent_orchestrator.pricing.catalog', retryLastMutation },
        mutationPayload: {},
      })
      if (outcome?.skipped) {
        flash(t('agent_orchestrator.pricing.sync.skipped', 'Price sync is switched off for this deployment.'), 'info')
      } else {
        flash(t('agent_orchestrator.pricing.sync.queued', 'Price sync queued. New prices and discrepancies appear here once it finishes.'), 'success')
      }
    } catch {
      flash(t('agent_orchestrator.pricing.sync.error', 'Could not queue the price sync.'), 'error')
    } finally {
      setSyncing(false)
    }
  }, [runMutation, retryLastMutation, t])

  const toggleWatch = React.useCallback(
    async (item: CatalogItemView) => {
      const watch = !item.watched
      setData((current) =>
        current
          ? { ...current, items: current.items?.map((entry) => (entry.key === item.key ? { ...entry, watched: watch } : entry)) }
          : current,
      )
      try {
        await runMutation({
          operation: () =>
            watch
              ? apiCallOrThrow(WATCHED_URL, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ provider: item.provider, model: item.model }),
                })
              : apiCallOrThrow(`${WATCHED_URL}?${new URLSearchParams({ provider: item.provider, model: item.model }).toString()}`, { method: 'DELETE' }),
          context: { contextId: 'agent_orchestrator.pricing.catalog', retryLastMutation },
          mutationPayload: { provider: item.provider, model: item.model, watched: watch },
        })
        if (scope === 'tracked') void currentLoad.current?.()
      } catch {
        setData((current) =>
          current
            ? { ...current, items: current.items?.map((entry) => (entry.key === item.key ? { ...entry, watched: !watch } : entry)) }
            : current,
        )
        flash(t('agent_orchestrator.pricing.watch.error', 'Could not update the watched models.'), 'error')
      }
    },
    [runMutation, retryLastMutation, scope, t],
  )

  const items = data?.items ?? []
  const counts = data?.counts ?? { tracked: 0, all: null, available: null, used: 0 }

  const providerOptions = data?.providerOptions ?? []
  const total = data?.total ?? 0

  React.useEffect(() => { setPage(1) }, [debouncedQuery, scope, provider])

  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  const openOverride = React.useCallback((value: OverridePrefill | null) => {
    setPrefill(value)
    setOverrideOpen(true)
  }, [])

  const columns = React.useMemo<ColumnDef<CatalogItemView>[]>(() => [
    {
      id: 'watched',
      header: '',
      meta: { maxWidth: '3rem' },
      cell: ({ row }) => {
        const watched = !!row.original.watched
        const label = watched
          ? t('agent_orchestrator.pricing.watch.remove', 'Stop watching')
          : t('agent_orchestrator.pricing.watch.add', 'Watch this model')
        const icon = <Star className={cn('size-4', watched ? 'fill-current text-foreground' : 'text-muted-foreground')} />
        if (!canManage) return watched ? <span title={label}>{icon}</span> : null
        return (
          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            aria-label={label}
            title={label}
            data-testid="pricing-watch-toggle"
            onClick={(event) => {
              event.stopPropagation()
              void toggleWatch(row.original)
            }}
          >
            {icon}
          </IconButton>
        )
      },
    },
    {
      id: 'model',
      header: t('agent_orchestrator.pricing.columns.model'),
      cell: ({ row }) => (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-mono text-sm text-foreground">{row.original.model}</span>
          <span className="text-xs text-muted-foreground">{row.original.provider}</span>
        </div>
      ),
    },
    {
      id: 'source',
      header: t('agent_orchestrator.pricing.columns.source'),
      cell: ({ row }) => (
        <Tag variant={SOURCE_TAG_VARIANT[row.original.source] ?? 'neutral'}>
          {t(`agent_orchestrator.pricing.source.${row.original.source}`)}
        </Tag>
      ),
    },
    {
      id: 'input',
      header: t('agent_orchestrator.pricing.columns.input'),
      cell: ({ row }) => <span className="tabular-nums">{formatRate(row.original.inputPer1M, locale)}</span>,
    },
    {
      id: 'cached',
      header: t('agent_orchestrator.pricing.columns.cachedInput'),
      cell: ({ row }) => <span className="tabular-nums text-muted-foreground">{formatRate(row.original.cachedInputPer1M, locale)}</span>,
    },
    {
      id: 'output',
      header: t('agent_orchestrator.pricing.columns.output'),
      cell: ({ row }) => <span className="tabular-nums">{formatRate(row.original.outputPer1M, locale)}</span>,
    },
    {
      id: 'context',
      header: t('agent_orchestrator.pricing.columns.context'),
      cell: ({ row }) => (
        <div className="flex items-center gap-1.5">
          <span className="tabular-nums text-muted-foreground">{formatTokens(row.original.contextWindow, locale)}</span>
          {row.original.hasContextTiers ? <Tag variant="warning">{t('agent_orchestrator.pricing.tiered')}</Tag> : null}
        </div>
      ),
    },
    {
      id: 'usage',
      header: t('agent_orchestrator.pricing.columns.usage30d'),
      cell: ({ row }) => {
        const usage = row.original.usage
        if (!usage) return <span className="text-muted-foreground">—</span>
        return (
          <div className="flex flex-col gap-0.5">
            <span className="tabular-nums text-foreground">{formatCost(usage.costMicros, null, row.original.currency, locale)}</span>
            <span className="text-xs text-muted-foreground">
              {t('agent_orchestrator.pricing.usageLine', '{runs} runs · {agents} agents', { runs: usage.runs, agents: usage.agents })}
            </span>
          </div>
        )
      },
    },
    {
      id: 'available',
      header: t('agent_orchestrator.pricing.columns.available'),
      cell: ({ row }) =>
        row.original.available ? (
          <StatusBadge variant="success" dot>{t('agent_orchestrator.pricing.availableYes')}</StatusBadge>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
  ], [t, locale, canManage, toggleWatch])

  const providers = data?.providers ?? []
  const unpriced = data?.unpricedModels ?? []

  return (
    <Page>
      <PageHeader
        title={t('agent_orchestrator.nav.modelPricing')}
        description={t('agent_orchestrator.pricing.description')}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={() => void load({ refresh: true })} disabled={loading}>
              <RotateCw className="size-4" />
              {t('agent_orchestrator.pricing.refresh')}
            </Button>
            {canManage ? (
              <Button variant="outline" onClick={() => void syncNow()} disabled={syncing}>
                <CloudDownload className="size-4" />
                {syncing ? t('agent_orchestrator.pricing.sync.running', 'Syncing…') : t('agent_orchestrator.pricing.sync.action', 'Sync now')}
              </Button>
            ) : null}
            {canManageOverrides ? (
              <Button onClick={() => openOverride(null)}>
                <Plus className="size-4" />
                {t('agent_orchestrator.pricing.addOverride')}
              </Button>
            ) : null}
          </div>
        }
      />
      <PageBody className="space-y-4">
        {error ? <ErrorMessage label={error} /> : null}
        {lacksTenantWideAuthority ? (
          <TenantWideReadOnlyNotice
            message={t(
              'agent_orchestrator.pricing.overridesTenantWideReadOnly',
              'Price overrides apply to every organization in this tenant. Only an administrator with access to all of its organizations can add or retire them.',
            )}
          />
        ) : null}
        {!data && loading ? <LoadingMessage label={t('agent_orchestrator.pricing.loading')} /> : null}
        {data ? (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <PlugZap className="size-4 text-muted-foreground" />
              {providers.length === 0 ? (
                <span className="text-muted-foreground">{t('agent_orchestrator.pricing.noProviders')}</span>
              ) : (
                providers.map((entry) =>
                  entry.error ? (
                    <StatusBadge key={entry.provider} variant="warning" dot>
                      {t('agent_orchestrator.pricing.providerError', '{provider}: unreachable ({code})', { provider: entry.provider, code: entry.error })}
                    </StatusBadge>
                  ) : (
                    <StatusBadge key={entry.provider} variant="success" dot>
                      {t('agent_orchestrator.pricing.providerModels', '{provider}: {count} models', { provider: entry.provider, count: entry.modelCount })}
                    </StatusBadge>
                  ),
                )
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                {t('agent_orchestrator.pricing.snapshotDate', 'Built-in snapshot: {date}', { date: data.builtinSnapshotDate ?? '—' })}
              </span>
            </div>

            {openDiscrepancies > 0 ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
                <Scale className="size-4 shrink-0" />
                <span>
                  {t('agent_orchestrator.pricing.discrepancies.banner', '{count} prices differ between LiteLLM and models.dev', { count: openDiscrepancies })}
                </span>
                <Button variant="ghost" size="sm" onClick={() => setDiscrepanciesOpen(true)}>
                  {t('agent_orchestrator.pricing.discrepancies.review', 'Review')}
                </Button>
              </div>
            ) : null}

            {unpriced.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
                <TriangleAlert className="size-4 shrink-0" />
                <span>{t('agent_orchestrator.pricing.unpriced', '{count} provider models have no price', { count: unpriced.length })}</span>
                {canManageOverrides
                  ? unpriced.slice(0, 6).map((entry) => (
                      <Button
                        key={`${entry.provider}/${entry.model}`}
                        variant="ghost"
                        size="sm"
                        onClick={() => openOverride({ provider: entry.provider, model: entry.model })}
                      >
                        <span className="font-mono text-xs">{entry.model}</span>
                      </Button>
                    ))
                  : null}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-3">
              <SearchInput
                value={query}
                onChange={setQuery}
                placeholder={t('agent_orchestrator.pricing.searchPlaceholder')}
                className="w-full max-w-xs"
              />
              <SegmentedControl value={scope} onValueChange={(value) => setScope(value as Scope)}>
                <SegmentedControlItem value="tracked">{t('agent_orchestrator.pricing.scope.tracked', 'Tracked ({count})', { count: counts.tracked })}</SegmentedControlItem>
                <SegmentedControlItem value="all">{counts.all == null ? t('agent_orchestrator.pricing.scope.allPlain', 'All') : t('agent_orchestrator.pricing.scope.all', 'All ({count})', { count: counts.all })}</SegmentedControlItem>
                <SegmentedControlItem value="available">{counts.available == null ? t('agent_orchestrator.pricing.scope.availablePlain', 'Available') : t('agent_orchestrator.pricing.scope.available', 'Available ({count})', { count: counts.available })}</SegmentedControlItem>
                <SegmentedControlItem value="used">{t('agent_orchestrator.pricing.scope.used', 'Used ({count})', { count: counts.used })}</SegmentedControlItem>
              </SegmentedControl>
              <Select value={provider} onValueChange={setProvider}>
                <SelectTrigger className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('agent_orchestrator.pricing.allProviders')}</SelectItem>
                  {providerOptions.map((option) => (
                    <SelectItem key={option} value={option}>{option}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <DataTable<CatalogItemView>
              columns={columns}
              data={items}
              onRowClick={(row) => setSelected(row)}
              emptyState={
                scope === 'tracked'
                  ? t(
                      'agent_orchestrator.pricing.tracked.empty',
                      'No tracked models yet. Models appear here once your agents use them, when you add a price override, or when you star them in All.',
                    )
                  : undefined
              }
              pagination={{
                page,
                pageSize,
                total,
                totalPages,
                totalIsCapped: false,
                onPageChange: setPage,
                pageSizeOptions: [20, 50, 100],
                onPageSizeChange: (next) => { setPageSize(next); setPage(1) },
              }}
            />
          </>
        ) : null}
      </PageBody>

      <PriceDetailDrawer
        item={selected}
        canManage={canManageOverrides}
        onOpenChange={(open) => { if (!open) setSelected(null) }}
        onAddVersion={(value) => openOverride(value)}
        onChanged={() => selected ? currentLoad.current?.({ retiredModelKey: selected.key }) : undefined}
      />
      <PriceDiscrepanciesDrawer
        open={discrepanciesOpen}
        canManage={canManage}
        onOpenChange={setDiscrepanciesOpen}
        onChanged={() => void loadDiscrepancyCount()}
      />
      <PriceOverrideDrawer
        open={overrideOpen}
        prefill={prefill}
        onOpenChange={setOverrideOpen}
        onSaved={() => {
          setSelected(null)
          void currentLoad.current?.()
        }}
      />
    </Page>
  )
}
