"use client"

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime, formatDurationSeconds } from '@open-mercato/shared/lib/time'
import type { QuoteViewItem } from './types'

export const QUOTE_VIEWS_PAGE_SIZE = 20

export type QuoteViewsTableProps = {
  items: QuoteViewItem[]
  total: number
  page: number
  pageSize: number
  isLoading: boolean
  onPageChange: (page: number) => void
  onRefresh: () => void
}

export function QuoteViewsTable({ items, total, page, pageSize, isLoading, onPageChange, onRefresh }: QuoteViewsTableProps) {
  const t = useT()
  const locale = useLocale()
  const emptyValue = t('sales.quotes.views.noValue', 'None')

  const columns = React.useMemo<ColumnDef<QuoteViewItem>[]>(() => [
    {
      accessorKey: 'startedAt',
      header: t('sales.quotes.views.columns.startedAt', 'Started'),
      cell: ({ row }) => formatDateTime(row.original.startedAt) ?? emptyValue,
    },
    {
      accessorKey: 'activeSeconds',
      header: t('sales.quotes.views.columns.activeTime', 'Active time'),
      cell: ({ row }) => formatDurationSeconds(row.original.activeSeconds, locale),
    },
    {
      accessorKey: 'tabSeconds',
      header: t('sales.quotes.views.columns.tabTime', 'Tab time'),
      cell: ({ row }) => formatDurationSeconds(row.original.tabSeconds, locale),
    },
    {
      accessorKey: 'maxScrollPercent',
      header: t('sales.quotes.views.columns.scroll', 'Scroll'),
      cell: ({ row }) => `${row.original.maxScrollPercent}%`,
    },
    {
      accessorKey: 'printedAt',
      header: t('sales.quotes.views.columns.printed', 'Printed'),
      cell: ({ row }) => (row.original.printedAt ? formatDateTime(row.original.printedAt) : emptyValue),
    },
    {
      accessorKey: 'channel',
      header: t('sales.quotes.views.columns.channel', 'Channel'),
      cell: ({ row }) =>
        row.original.channel === 'portal'
          ? t('sales.quotes.views.channel.portal', 'Customer portal')
          : t('sales.quotes.views.channel.publicLink', 'Link'),
    },
    {
      accessorKey: 'viewerLabel',
      header: t('sales.quotes.views.columns.viewer', 'Viewer'),
      cell: ({ row }) => row.original.viewerLabel ?? t('sales.quotes.views.anonymousViewer', 'Someone with the link'),
      meta: { truncate: true, maxWidth: '16rem' },
    },
  ], [emptyValue, locale, t])

  return (
    <DataTable<QuoteViewItem>
      data={items}
      columns={columns}
      embedded
      extensionTableId="sales.quote_views"
      isLoading={isLoading}
      disableRowClick
      refreshButton={{
        label: t('sales.quotes.views.refresh', 'Refresh'),
        onRefresh,
        isRefreshing: isLoading,
      }}
      pagination={{
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / Math.max(1, pageSize))),
        onPageChange,
      }}
    />
  )
}

export default QuoteViewsTable
