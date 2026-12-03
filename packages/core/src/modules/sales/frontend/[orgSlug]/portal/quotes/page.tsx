"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { ChevronRight, FileText } from 'lucide-react'
import { replaceWithPageReload } from '@open-mercato/shared/lib/navigation/pageReload'
import { buildPortalLoginHref } from '@open-mercato/shared/lib/navigation/portalReturnTo'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'
import { PortalPageHeader } from '@open-mercato/ui/portal/components/PortalPageHeader'
import { PortalQuoteStatusBadge } from '../../../../components/portal-quotes/PortalQuoteStatusBadge'
import {
  PORTAL_QUOTES_API_PATH,
  PORTAL_QUOTES_DEFAULT_PAGE_SIZE,
  PORTAL_QUOTES_MAX_PAGE_SIZE,
  type PortalQuoteListItem,
  type PortalQuoteListResponse,
} from '../../../../components/portal-quotes/types'

type Props = { params: { orgSlug: string } }

const PAGE_SIZE_OPTIONS = [10, PORTAL_QUOTES_DEFAULT_PAGE_SIZE, PORTAL_QUOTES_MAX_PAGE_SIZE]

function formatDate(value: string | null, fallback: string, locale: string): string {
  if (!value) return fallback
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return fallback
  return date.toLocaleDateString(locale || undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function formatTotal(item: PortalQuoteListItem, fallback: string): string {
  if (!item.grandTotalGrossAmount) return fallback
  return item.currencyCode ? `${item.grandTotalGrossAmount} ${item.currencyCode}` : item.grandTotalGrossAmount
}

export default function SalesPortalQuotesListPage({ params }: Props) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { auth } = usePortalContext()
  const { user, loading } = auth
  const orgSlug = params.orgSlug
  const [rows, setRows] = React.useState<PortalQuoteListItem[]>([])
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(PORTAL_QUOTES_DEFAULT_PAGE_SIZE)
  const [total, setTotal] = React.useState(0)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!loading && !user) replaceWithPageReload(buildPortalLoginHref(orgSlug, '/quotes'))
  }, [loading, user, orgSlug])

  React.useEffect(() => {
    if (!user) return
    let cancelled = false
    setIsLoading(true)
    setError(null)
    const query = new URLSearchParams({ page: String(page), pageSize: String(Math.min(pageSize, PORTAL_QUOTES_MAX_PAGE_SIZE)) })
    apiCall<PortalQuoteListResponse>(`${PORTAL_QUOTES_API_PATH}?${query.toString()}`)
      .then((response) => {
        if (cancelled) return
        if (!response.ok || !response.result) {
          setError(t('sales.portal.quotes.errors.loadList', 'Failed to load your quotes.'))
          setRows([])
          setTotal(0)
          return
        }
        setRows(Array.isArray(response.result.items) ? response.result.items : [])
        setTotal(typeof response.result.total === 'number' ? response.result.total : 0)
      })
      .catch(() => {
        if (cancelled) return
        setError(t('sales.portal.quotes.errors.loadList', 'Failed to load your quotes.'))
        setRows([])
        setTotal(0)
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [page, pageSize, t, user])

  const notAvailable = t('sales.portal.quotes.value.notAvailable', '—')

  const columns = React.useMemo<ColumnDef<PortalQuoteListItem>[]>(() => [
    {
      accessorKey: 'quoteNumber',
      header: t('sales.portal.quotes.column.number', 'Number'),
      cell: ({ row }) => <span className="font-medium text-foreground">{row.original.quoteNumber}</span>,
      meta: { truncate: true, maxWidth: 240 },
    },
    {
      accessorKey: 'sentAt',
      header: t('sales.portal.quotes.column.sentAt', 'Sent'),
      cell: ({ row }) => formatDate(row.original.sentAt, notAvailable, locale),
      meta: { maxWidth: 160 },
    },
    {
      accessorKey: 'validUntil',
      header: t('sales.portal.quotes.column.validUntil', 'Valid until'),
      cell: ({ row }) => formatDate(row.original.validUntil, notAvailable, locale),
      meta: { maxWidth: 160 },
    },
    {
      accessorKey: 'grandTotalGrossAmount',
      header: t('sales.portal.quotes.column.total', 'Total'),
      cell: ({ row }) => formatTotal(row.original, notAvailable),
      meta: { maxWidth: 180 },
    },
    {
      accessorKey: 'status',
      header: t('sales.portal.quotes.column.status', 'Status'),
      cell: ({ row }) => <PortalQuoteStatusBadge status={row.original.status} isExpired={row.original.isExpired} />,
      meta: { maxWidth: 200 },
    },
    {
      id: 'open',
      header: '',
      meta: { maxWidth: 48 },
      cell: () => <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />,
    },
  ], [locale, notAvailable, t])

  if (loading) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (!user) return null

  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)))

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 pt-2">
      <PortalPageHeader
        title={t('sales.portal.quotes.listTitle', 'Quotes')}
        description={t('sales.portal.quotes.listDescription', 'Quotes sent to you. Open one to review, save it as PDF or accept it.')}
      />
      {error ? <ErrorMessage label={error} /> : null}
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <DataTable<PortalQuoteListItem>
          embedded
          columns={columns}
          data={rows}
          isLoading={isLoading}
          error={error}
          pagination={{
            page,
            pageSize,
            total,
            totalPages,
            pageSizeOptions: PAGE_SIZE_OPTIONS,
            onPageChange: setPage,
            onPageSizeChange: (nextPageSize) => {
              setPageSize(Math.min(nextPageSize, PORTAL_QUOTES_MAX_PAGE_SIZE))
              setPage(1)
            },
          }}
          onRowClick={(row) => {
            router.push(`/${orgSlug}/portal/quotes/${encodeURIComponent(row.id)}`)
          }}
          rowClickActionIds={['open']}
          emptyState={(
            <EmptyState
              variant="subtle"
              size="lg"
              icon={<FileText className="size-5" aria-hidden />}
              title={t('sales.portal.quotes.empty.title', 'No quotes yet')}
              description={t('sales.portal.quotes.empty.description', 'Quotes sent to you appear here. Accepted quotes become orders and leave this list.')}
            />
          )}
        />
      </section>
    </div>
  )
}
