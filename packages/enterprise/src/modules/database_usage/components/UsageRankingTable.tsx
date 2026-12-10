"use client"

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import {
  formatBytesDecimal,
  formatEstimatedRowsDecimal,
  formatSharePercent,
} from './formatters'
import type { DatabaseUsageEntityRow, DatabaseUsageMetric } from './types'

export interface UsageRankingTableProps {
  items: DatabaseUsageEntityRow[]
  metric: DatabaseUsageMetric
  page: number
  pageSize: number
  total: number
  totalPages: number
  loading: boolean
  hasActiveFilters: boolean
  onPageChange: (page: number) => void
  onSelectEntity: (entityId: string, trigger: HTMLElement | null) => void
  onSelectModule: (moduleId: string) => void
  onClearFilters: () => void
}

export function UsageRankingTable({
  items,
  metric,
  page,
  pageSize,
  total,
  totalPages,
  loading,
  hasActiveFilters,
  onPageChange,
  onSelectEntity,
  onSelectModule,
  onClearFilters,
}: UsageRankingTableProps) {
  const t = useT()
  const locale = useLocale()

  const columns = React.useMemo<ColumnDef<DatabaseUsageEntityRow>[]>(
    () => [
      {
        id: 'entity',
        accessorKey: 'displayLabel',
        header: t('database_usage.table.entity', 'Entity'),
        cell: ({ row }) => {
          const item = row.original
          return (
            <div className="flex flex-col gap-0.5">
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto justify-start p-0 text-left font-medium"
                data-entity-row-trigger={item.id}
                onClick={(event) => onSelectEntity(item.id, event.currentTarget)}
              >
                {item.displayLabel}
              </Button>
              <span className="font-mono text-xs text-muted-foreground">{item.qualifiedName}</span>
            </div>
          )
        },
      },
      {
        id: 'module',
        accessorKey: 'moduleLabel',
        header: t('database_usage.table.module', 'Module'),
        cell: ({ row }) => {
          const item = row.original
          return (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto px-1.5 py-0.5 text-xs font-normal text-foreground"
              onClick={() => onSelectModule(item.moduleId)}
            >
              {item.moduleLabel}
            </Button>
          )
        },
      },
      {
        id: 'size',
        accessorKey: 'totalBytes',
        header: () => (
          <span className={metric === 'size' ? 'font-semibold text-foreground' : undefined}>
            {t('database_usage.table.diskSize', 'Allocated disk')}
            {metric === 'size' ? ' ↓' : ''}
          </span>
        ),
        cell: ({ row }) => (
          <span className="tabular-nums font-medium">
            {row.original.missingRelation
              ? t('database_usage.table.missingRelation', 'Missing')
              : formatBytesDecimal(row.original.totalBytes, locale)}
          </span>
        ),
      },
      {
        id: 'records',
        accessorKey: 'estimatedRows',
        header: () => (
          <span className={metric === 'records' ? 'font-semibold text-foreground' : undefined}>
            {t('database_usage.table.estimatedRecords', 'Estimated records')}
            {metric === 'records' ? ' ↓' : ''}
          </span>
        ),
        cell: ({ row }) => {
          const item = row.original
          const unknown = item.estimatedRows === null || item.estimateQuality === 'unknown'
          return (
            <div className="flex items-center gap-1.5 tabular-nums">
              <span>
                {unknown
                  ? t('database_usage.table.unknownEstimate', 'Unknown')
                  : formatEstimatedRowsDecimal(item.estimatedRows, locale)}
              </span>
              {item.estimateQuality === 'partial' || item.estimateQuality === 'catalog_fallback' ? (
                <Badge variant="outline">
                  {t(
                    `database_usage.estimateQualityShort.${item.estimateQuality}`,
                    item.estimateQuality === 'partial' ? 'Partial' : 'Catalog',
                  )}
                </Badge>
              ) : null}
            </div>
          )
        },
      },
      {
        id: 'share',
        accessorKey: 'sharePercent',
        header: t('database_usage.table.share', 'Share'),
        cell: ({ row }) => (
          <span className="tabular-nums text-muted-foreground">
            {formatSharePercent(row.original.sharePercent, locale)}
          </span>
        ),
      },
    ],
    [locale, metric, onSelectEntity, onSelectModule, t],
  )

  return (
    <DataTable
      title={t('database_usage.table.title', 'Entity ranking')}
      columns={columns}
      data={items}
      isLoading={loading}
      showQueryTime={false}
      disableRowClick
      pagination={{
        page,
        pageSize,
        total,
        totalPages,
        onPageChange,
      }}
      emptyState={
        hasActiveFilters ? (
          <EmptyState
            title={t('database_usage.empty.noMatchTitle', 'No entities match the current filter')}
            description={t(
              'database_usage.empty.noMatchDescription',
              'Clear the search or module filter to see all enabled relations in this snapshot.',
            )}
            action={{
              label: t('database_usage.filters.clear', 'Clear filters'),
              onClick: onClearFilters,
            }}
          />
        ) : (
          <EmptyState
            title={t('database_usage.empty.noRelationsTitle', 'No enabled relations attributed')}
            description={t(
              'database_usage.empty.noRelationsDescription',
              'Enabled modules expose no managed PostgreSQL tables in this snapshot.',
            )}
          />
        )
      }
    />
  )
}
