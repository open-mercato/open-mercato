"use client"

import * as React from 'react'
import { ArrowLeft, LayoutGrid, Table as TableIcon } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type {
  DatabaseUsageMetric,
  DatabaseUsageModuleSummaryDto,
  DatabaseUsageViewMode,
} from './types'

export interface UsageToolbarProps {
  metric: DatabaseUsageMetric
  viewMode: DatabaseUsageViewMode
  moduleFilter: string
  searchInput: string
  modules: DatabaseUsageModuleSummaryDto[]
  activeModuleSummary: DatabaseUsageModuleSummaryDto | null
  hasActiveFilters: boolean
  onMetricChange: (metric: DatabaseUsageMetric) => void
  onViewModeChange: (viewMode: DatabaseUsageViewMode) => void
  onModuleChange: (moduleId: string) => void
  onSearchChange: (value: string) => void
  onClearFilters: () => void
}

export function UsageToolbar({
  metric,
  viewMode,
  moduleFilter,
  searchInput,
  modules,
  activeModuleSummary,
  hasActiveFilters,
  onMetricChange,
  onViewModeChange,
  onModuleChange,
  onSearchChange,
  onClearFilters,
}: UsageToolbarProps) {
  const t = useT()

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('database_usage.controls.metricGroup', 'Ranking metric')}
            className="inline-flex rounded-lg border border-border bg-muted p-0.5"
          >
            <Button
              type="button"
              size="sm"
              variant={metric === 'size' ? 'secondary' : 'ghost'}
              aria-pressed={metric === 'size'}
              onClick={() => onMetricChange('size')}
            >
              {t('database_usage.controls.diskSize', 'Disk size')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={metric === 'records' ? 'secondary' : 'ghost'}
              aria-pressed={metric === 'records'}
              onClick={() => onMetricChange('records')}
            >
              {t('database_usage.controls.estimatedRecords', 'Estimated records')}
            </Button>
          </div>

          <select
            aria-label={t('database_usage.controls.moduleFilter', 'Filter by module')}
            value={moduleFilter}
            onChange={(event) => onModuleChange(event.target.value)}
            className="h-9 min-w-0 max-w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">{t('database_usage.controls.allModules', 'All enabled modules')}</option>
            {modules.map((mod) => (
              <option key={mod.id} value={mod.id}>
                {mod.label} ({mod.entityCount})
              </option>
            ))}
          </select>

          <Input
            type="search"
            value={searchInput}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t('database_usage.controls.searchPlaceholder', 'Search entities or tables...')}
            aria-label={t('database_usage.controls.searchAria', 'Search entities or tables')}
            className="w-56"
          />

          {hasActiveFilters ? (
            <Button type="button" variant="ghost" size="sm" onClick={onClearFilters}>
              {t('database_usage.filters.clear', 'Clear filters')}
            </Button>
          ) : null}
        </div>

        <div
          role="group"
          aria-label={t('database_usage.controls.viewGroup', 'View mode')}
          className="inline-flex rounded-lg border border-border bg-muted p-0.5"
        >
          <Button
            type="button"
            size="sm"
            variant={viewMode === 'treemap' ? 'secondary' : 'ghost'}
            aria-pressed={viewMode === 'treemap'}
            onClick={() => onViewModeChange('treemap')}
          >
            <LayoutGrid className="mr-1.5 h-3.5 w-3.5" />
            {t('database_usage.controls.treemapView', 'Treemap')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={viewMode === 'table' ? 'secondary' : 'ghost'}
            aria-pressed={viewMode === 'table'}
            onClick={() => onViewModeChange('table')}
          >
            <TableIcon className="mr-1.5 h-3.5 w-3.5" />
            {t('database_usage.controls.tableView', 'Table')}
          </Button>
        </div>
      </div>

      {activeModuleSummary ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => onModuleChange('')}
          >
            <ArrowLeft className="mr-1 h-3.5 w-3.5" />
            {t('database_usage.controls.backToAllModules', 'All modules')}
          </Button>
          <span>/</span>
          <span className="font-medium text-foreground">{activeModuleSummary.label}</span>
        </div>
      ) : null}
    </div>
  )
}
