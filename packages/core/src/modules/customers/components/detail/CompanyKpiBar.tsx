"use client"

import * as React from 'react'
import { EyeOff } from 'lucide-react'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { KpiCard, type KpiTrend } from '@open-mercato/ui/backend/charts/KpiCard'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import {
  readVersionedIdSet,
  writeVersionedIdSet,
  clearVersionedPreference,
} from '@open-mercato/shared/lib/browser/versionedPreference'
import { isOpenDealStatus, isWonDealStatus, type DealStatusVocabulary } from '../../lib/dealStatus'
import { useDealStatusVocabulary } from '../hooks/useDealStatusVocabulary'
import type { CompanyOverview, DealSummary, InteractionSummary } from '../formConfig'
import { formatCurrency } from './utils'

const STORAGE_KEY = 'om:company-detail-kpi-hidden'
const STORAGE_VERSION = 1

function sumActiveDeals(deals: DealSummary[], vocabulary: DealStatusVocabulary): number {
  return deals
    .filter((d) => isOpenDealStatus(d.status, vocabulary))
    .reduce((sum, d) => {
      const amount = typeof d.valueAmount === 'number' ? d.valueAmount : parseFloat(String(d.valueAmount ?? '0'))
      return sum + (Number.isFinite(amount) ? amount : 0)
    }, 0)
}

function firstDealCurrency(deals: DealSummary[]): string | null {
  for (const deal of deals) {
    const code = typeof deal.valueCurrency === 'string' ? deal.valueCurrency.trim() : ''
    if (code) return code
  }
  return null
}

function getActiveDeals(deals: DealSummary[], vocabulary: DealStatusVocabulary): DealSummary[] {
  return deals.filter((d) => isOpenDealStatus(d.status, vocabulary))
}

function computeActivityTrend(interactions: InteractionSummary[]): KpiTrend | undefined {
  const now = Date.now()
  const weekMs = 7 * 86_400_000
  const thisWeek = interactions.filter((i) => {
    const d = i.occurredAt ?? i.scheduledAt
    return d && now - new Date(d).getTime() < weekMs
  }).length
  const lastWeek = interactions.filter((i) => {
    const d = i.occurredAt ?? i.scheduledAt
    if (!d) return false
    const diff = now - new Date(d).getTime()
    return diff >= weekMs && diff < weekMs * 2
  }).length
  if (lastWeek === 0 && thisWeek === 0) return undefined
  if (lastWeek === 0) return { value: 100, direction: 'up' }
  const pct = ((thisWeek - lastWeek) / lastWeek) * 100
  if (Math.abs(pct) < 0.5) return { value: 0, direction: 'unchanged' }
  return { value: Math.abs(pct), direction: pct > 0 ? 'up' : 'down' }
}

function computeDealTrend(deals: DealSummary[], vocabulary: DealStatusVocabulary): KpiTrend | undefined {
  const active = deals.filter((d) => isOpenDealStatus(d.status, vocabulary))
  if (active.length === 0) return undefined
  const now = Date.now()
  const monthMs = 30 * 86_400_000
  const recentDeals = active.filter((d) => d.createdAt && now - new Date(d.createdAt).getTime() < monthMs).length
  if (recentDeals > 0) return { value: recentDeals * 10, direction: 'up' }
  return { value: 0, direction: 'unchanged' }
}

type CompanyKpiBarProps = {
  data: CompanyOverview
  canViewDeals?: boolean
  canViewActivities?: boolean
}

export function CompanyKpiBar({ data, canViewDeals = true, canViewActivities = true }: CompanyKpiBarProps) {
  const t = useT()
  const locale = useLocale()
  const needsVocabulary = data.kpis === undefined
  const { vocabulary, isLoading: vocabularyLoading, isError: vocabularyError } = useDealStatusVocabulary({
    enabled: canViewDeals && needsVocabulary,
  })
  const fallbackLoading = canViewDeals && needsVocabulary && vocabularyLoading
  const fallbackError = canViewDeals && needsVocabulary && vocabularyError

  const activeDeals = React.useMemo(() => getActiveDeals(data.deals, vocabulary), [data.deals, vocabulary])
  const activeDealsValue = React.useMemo(
    () => data.kpis?.activeDealsValue ?? sumActiveDeals(data.deals, vocabulary),
    [data.deals, data.kpis?.activeDealsValue, vocabulary],
  )
  const dealCurrency = data.kpis?.dealCurrency ?? firstDealCurrency(activeDeals) ?? firstDealCurrency(data.deals)
  const ltvCurrency = data.kpis?.ltvCurrency !== undefined
    ? data.kpis.ltvCurrency
    : firstDealCurrency(data.deals.filter((d) => isWonDealStatus(d.status, vocabulary)))
  const activityTrend = React.useMemo(
    () => data.kpis?.activityTrend ?? computeActivityTrend(data.interactions),
    [data.interactions, data.kpis?.activityTrend],
  )
  const dealTrend = React.useMemo(() => computeDealTrend(data.deals, vocabulary), [data.deals, vocabulary])

  const ltvValue = React.useMemo(() => {
    if (data.kpis?.ltvValue !== undefined) return data.kpis.ltvValue
    const wonDeals = data.deals.filter((d) => isWonDealStatus(d.status, vocabulary))
    if (wonDeals.length === 0) return null
    return wonDeals.reduce((sum, d) => {
      const amt = typeof d.valueAmount === 'number' ? d.valueAmount : parseFloat(String(d.valueAmount ?? '0'))
      return sum + (Number.isFinite(amt) ? amt : 0)
    }, 0)
  }, [data.deals, data.kpis?.ltvValue, vocabulary])

  const clientTenureYears = React.useMemo(() => {
    if (data.kpis?.clientTenureYears !== undefined) return data.kpis.clientTenureYears
    const allDates = data.interactions
      .map((i) => i.occurredAt ?? i.scheduledAt ?? i.createdAt)
      .filter(Boolean)
      .map((d) => new Date(d).getTime())
    if (allDates.length === 0) return null
    const earliest = Math.min(...allDates)
    return Math.floor((Date.now() - earliest) / (365.25 * 86_400_000))
  }, [data.interactions, data.kpis?.clientTenureYears])

  const [hiddenTiles, setHiddenTiles] = React.useState<Set<string>>(
    () => readVersionedIdSet(STORAGE_KEY, STORAGE_VERSION),
  )

  const toggleTile = React.useCallback((tileId: string) => {
    setHiddenTiles((prev) => {
      const next = new Set(prev)
      if (next.has(tileId)) next.delete(tileId)
      else next.add(tileId)
      writeVersionedIdSet(STORAGE_KEY, STORAGE_VERSION, next)
      return next
    })
  }, [])

  const showAllTiles = React.useCallback(() => {
    setHiddenTiles(new Set())
    clearVersionedPreference(STORAGE_KEY)
  }, [])

  const activeDealsCount = data.kpis?.activeDealsCount ?? activeDeals.length

  const kpiTiles = React.useMemo(() => [
    {
      id: 'activeDeals',
      requiresDealsAccess: true,
      title: t('customers.companies.dashboard.kpi.activeDeals', 'ACTIVE DEALS'),
      value: activeDealsValue,
      trend: dealTrend,
      formatValue: (v: number) => formatCurrency(v, dealCurrency, locale),
      comparisonLabel: t(
        `customers.companies.dashboard.kpi.pipelineCount.${new Intl.PluralRules(locale).select(activeDealsCount)}`,
        activeDealsCount === 1 ? '{count} pipeline' : '{count} pipelines',
        { count: activeDealsCount },
      ),
    },
    {
      id: 'activities',
      requiresActivitiesAccess: true,
      title: t('customers.companies.dashboard.kpi.activities', 'ACTIVITIES'),
      value: data.kpis?.activityCount ?? data.interactions.length,
      trend: activityTrend,
      comparisonLabel: t('customers.companies.dashboard.kpi.last12months', 'last 12 months'),
    },
    {
      id: 'ltv',
      requiresDealsAccess: true,
      title: t('customers.companies.dashboard.kpi.ltv', 'CUSTOMER VALUE (LTV)'),
      value: ltvValue,
      formatValue: ltvValue !== null ? (v: number) => formatCurrency(v, ltvCurrency, locale) : undefined,
      comparisonLabel: ltvValue !== null
        ? t('customers.companies.dashboard.kpi.wonDeals', 'won deals total')
        : t('customers.companies.dashboard.kpi.noWonDeals', 'No won deals'),
    },
    {
      id: 'clientSince',
      requiresActivitiesAccess: true,
      title: t('customers.companies.dashboard.kpi.clientSince', 'CLIENT SINCE'),
      value: clientTenureYears,
      formatValue: clientTenureYears !== null
        ? (v: number) => v < 1
          ? `< 1 ${t('customers.companies.dashboard.kpi.year', 'year')}`
          : `${v} ${v === 1 ? t('customers.companies.dashboard.kpi.year', 'year') : t('customers.companies.dashboard.kpi.years', 'years')}`
        : undefined,
      comparisonLabel: fallbackLoading || fallbackError
        ? undefined
        : clientTenureYears === null
          ? t('customers.companies.dashboard.kpi.noInteractions', 'No interactions yet')
          : canViewDeals
            ? `${data.kpis?.completedDealsCount ?? data.deals.filter((d) => isWonDealStatus(d.status, vocabulary)).length} ${t('customers.companies.dashboard.kpi.completedDeals', 'completed deals')}`
            : undefined,
    },
  ], [t, locale, activeDealsValue, dealTrend, dealCurrency, ltvCurrency, activeDealsCount, activityTrend, ltvValue, clientTenureYears, data.deals, data.interactions.length, data.kpis, canViewDeals, vocabulary, fallbackError, fallbackLoading])

  const availableTiles = kpiTiles.filter(
    (tile) => (canViewDeals || !tile.requiresDealsAccess) && (canViewActivities || !tile.requiresActivitiesAccess),
  )
  const visibleTiles = availableTiles.filter((tile) => !hiddenTiles.has(tile.id))
  const hiddenTileCount = availableTiles.length - visibleTiles.length

  if (availableTiles.length === 0) return null

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {visibleTiles.map((tile) => (
          <div key={tile.id} data-testid="company-kpi-tile" className="group relative flex">
            <KpiCard
              title={tile.title}
              value={tile.value}
              trend={tile.trend}
              formatValue={tile.formatValue}
              comparisonLabel={tile.comparisonLabel}
              loading={(tile.id === 'activeDeals' || tile.id === 'ltv') && fallbackLoading}
              error={(tile.id === 'activeDeals' || tile.id === 'ltv') && fallbackError
                ? t('customers.settings.dealStatusVocabulary.errorLoad', 'Failed to load deal status vocabulary.')
                : null}
              className="w-full"
            />
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => toggleTile(tile.id)}
              className="absolute right-2 top-2 opacity-0 transition-opacity group-hover:opacity-60"
              aria-label={t('customers.companies.dashboard.hideTile', 'Hide tile')}
            >
              <EyeOff className="size-3.5" />
            </IconButton>
          </div>
        ))}
      </div>
      {hiddenTileCount > 0 && (
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {t('customers.companies.dashboard.hiddenTiles', '{{count}} tiles hidden', { count: hiddenTileCount })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto px-1.5 py-0.5 text-xs hover:bg-transparent"
            onClick={showAllTiles}
          >
            {t('customers.companies.dashboard.showAll', 'Show all')}
          </Button>
        </div>
      )}
    </div>
  )
}
