"use client"

import * as React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useUrlSearchState } from '@open-mercato/ui/backend/hooks/useUrlSearchState'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Settings, Inbox, Copy } from 'lucide-react'
import { CategoryBadge, useCategoryLabels } from '../../components/proposals/CategoryBadge'

type ProposalRow = {
  id: string
  summary: string
  confidence: string
  status: string
  category?: string | null
  inboxEmailId: string
  createdAt: string
  participants?: { name: string; email: string }[]
  actionCount?: number
  pendingActionCount?: number
  discrepancyCount?: number
  emailSubject?: string | null
  emailFrom?: string | null
  receivedAt?: string | null
}

type ProposalListResponse = {
  items?: ProposalRow[]
  total?: number
  page?: number
  totalPages?: number
  totalIsCapped?: boolean
}

type StatusCounts = {
  pending: number
  partial: number
  accepted: number
  rejected: number
  byCategory?: Record<string, number>
}

const STATUS_COLORS: Record<string, string> = {
  pending: 'bg-status-warning-bg text-status-warning-text',
  partial: 'bg-status-info-bg text-status-info-text',
  accepted: 'bg-status-success-bg text-status-success-text',
  rejected: 'bg-status-error-bg text-status-error-text',
  processing: 'bg-status-info-bg text-status-info-text',
}

function ConfidenceBadge({ value }: { value: string }) {
  const num = parseFloat(value)
  const pct = Math.round(num * 100)
  const color = num >= 0.8 ? 'bg-status-success-bg text-status-success-text' : num >= 0.6 ? 'bg-status-warning-bg text-status-warning-text' : 'bg-status-error-bg text-status-error-text'
  return <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${color}`}>{pct}%</span>
}

function StatusBadge({ status }: { status: string }) {
  const t = useT()
  const statusLabels: Record<string, string> = {
    pending: t('inbox_ops.status.pending', 'Pending'),
    partial: t('inbox_ops.status.partial', 'Partial'),
    accepted: t('inbox_ops.status.accepted', 'Accepted'),
    rejected: t('inbox_ops.status.rejected', 'Rejected'),
    processing: t('inbox_ops.status.processing', 'Processing'),
  }
  const color = STATUS_COLORS[status] || 'bg-muted text-muted-foreground'
  return <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${color}`}>{statusLabels[status] || status}</span>
}

export default function InboxOpsProposalsPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'inbox-ops-proposals',
  })

  const queryClient = useQueryClient()
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(25)
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [search, setSearch] = useUrlSearchState()
  const [copied, setCopied] = React.useState(false)

  const statusFilter = typeof filterValues.status === 'string' ? filterValues.status : undefined
  const categoryFilter = typeof filterValues.category === 'string' ? filterValues.category : undefined

  const term = search.trim()
  const proposals = useQuery({
    queryKey: ['inbox_ops', scopeVersion, 'proposals', page, pageSize, statusFilter, categoryFilter, term],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
      if (statusFilter) params.set('status', statusFilter)
      if (categoryFilter) params.set('category', categoryFilter)
      if (term) params.set('search', term)
      const result = await apiCall<ProposalListResponse>(`/api/inbox_ops/proposals?${params}`, { signal })
      if (!result.ok || !result.result?.items) throw new Error('Failed to load inbox proposals')
      return result.result
    },
    retry: false,
  })
  const { data: counts } = useQuery({
    queryKey: ['inbox_ops', scopeVersion, 'counts'],
    queryFn: async ({ signal }) => {
      const result = await apiCall<StatusCounts>('/api/inbox_ops/proposals/counts', { signal })
      return result.ok ? result.result : null
    },
    retry: false,
  })
  const { data: settings } = useQuery({
    queryKey: ['inbox_ops', scopeVersion, 'settings'],
    queryFn: async ({ signal }) => {
      const result = await apiCall<{ settings: { inboxAddress?: string } | null }>('/api/inbox_ops/settings', { signal })
      return result.ok ? result.result?.settings ?? null : null
    },
    retry: false,
  })
  const { items = [], total = 0, totalIsCapped = false } = proposals.data ?? {}

  const handleCopyAddress = React.useCallback(async () => {
    if (!settings?.inboxAddress) return
    try {
      await navigator.clipboard.writeText(settings.inboxAddress)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      flash(t('inbox_ops.settings.copy_failed', 'Could not copy the inbox address'), 'error')
    }
  }, [settings, t])

  const handleRefresh = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['inbox_ops', scopeVersion, 'proposals'] })
    void queryClient.invalidateQueries({ queryKey: ['inbox_ops', scopeVersion, 'counts'] })
  }, [queryClient, scopeVersion])

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    setFilterValues(values)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const handleRejectProposal = React.useCallback(async (proposalId: string) => {
    const confirmed = await confirm({
      title: t('inbox_ops.action.reject_all', 'Reject Proposal'),
      text: t('inbox_ops.action.reject_all_confirm', 'Reject all pending actions in this proposal?'),
    })
    if (!confirmed) return

    const result = await runMutation({
      operation: () => apiCall<{ ok: boolean }>(
        `/api/inbox_ops/proposals/${proposalId}/reject`,
        { method: 'POST' },
      ),
      context: {},
    })
    if (result?.ok && result.result?.ok) {
      flash(t('inbox_ops.action.proposal_rejected', 'Proposal rejected'), 'success')
      handleRefresh()
    } else {
      flash(t('inbox_ops.flash.action_reject_failed', 'Failed to reject'), 'error')
    }
  }, [confirm, t, handleRefresh, runMutation])

  const categoryLabels = useCategoryLabels()
  const byCategory = counts?.byCategory || {}

  const filters = React.useMemo<FilterDef[]>(() => [
    {
      id: 'status',
      label: t('inbox_ops.list.filters.status', 'Status'),
      type: 'select',
      options: [
        { value: 'pending', label: `${t('inbox_ops.status.pending', 'Pending')} (${counts?.pending ?? 0})` },
        { value: 'partial', label: `${t('inbox_ops.status.partial', 'Partial')} (${counts?.partial ?? 0})` },
        { value: 'accepted', label: `${t('inbox_ops.status.accepted', 'Accepted')} (${counts?.accepted ?? 0})` },
        { value: 'rejected', label: `${t('inbox_ops.status.rejected', 'Rejected')} (${counts?.rejected ?? 0})` },
      ],
    },
    {
      id: 'category',
      label: t('inbox_ops.category', 'Category'),
      type: 'select',
      options: [
        { value: 'rfq', label: `${categoryLabels.rfq} (${byCategory.rfq || 0})` },
        { value: 'order', label: `${categoryLabels.order} (${byCategory.order || 0})` },
        { value: 'order_update', label: `${categoryLabels.order_update} (${byCategory.order_update || 0})` },
        { value: 'complaint', label: `${categoryLabels.complaint} (${byCategory.complaint || 0})` },
        { value: 'shipping_update', label: `${categoryLabels.shipping_update} (${byCategory.shipping_update || 0})` },
        { value: 'inquiry', label: `${categoryLabels.inquiry} (${byCategory.inquiry || 0})` },
        { value: 'payment', label: `${categoryLabels.payment} (${byCategory.payment || 0})` },
        { value: 'other', label: `${categoryLabels.other} (${byCategory.other || 0})` },
      ],
    },
  ], [t, counts, categoryLabels, byCategory])

  const columns: ColumnDef<ProposalRow>[] = React.useMemo(() => [
    {
      accessorKey: 'summary',
      header: t('inbox_ops.summary', 'Summary'),
      cell: ({ row }) => (
        <div className="min-w-0">
          <Link
            href={`/backend/inbox-ops/proposals/${row.original.id}`}
            className="text-sm font-medium text-primary hover:underline truncate max-w-[300px] block"
          >
            {row.original.emailSubject || row.original.summary?.slice(0, 80) || t('inbox_ops.untitled_proposal', 'Untitled proposal')}
          </Link>
          {row.original.emailFrom && (
            <span className="text-xs text-muted-foreground truncate block">{row.original.emailFrom}</span>
          )}
        </div>
      ),
    },
    {
      accessorKey: 'status',
      header: t('inbox_ops.list.status', 'Status'),
      cell: ({ row }) => <StatusBadge status={row.original.status} />,
    },
    {
      accessorKey: 'category',
      header: t('inbox_ops.category', 'Category'),
      cell: ({ row }) => <CategoryBadge category={row.original.category} />,
    },
    {
      id: 'actions_count',
      header: t('inbox_ops.list.progress', 'Progress'),
      cell: ({ row }) => {
        const pending = row.original.pendingActionCount ?? 0
        const total = row.original.actionCount ?? 0
        if (total === 0) return <span className="text-sm text-muted-foreground">—</span>
        return (
          <span className="text-sm text-muted-foreground">
            {t('inbox_ops.list.action_summary', '{pending}/{total} actions')
              .replace('{pending}', String(pending))
              .replace('{total}', String(total))}
          </span>
        )
      },
    },
    {
      accessorKey: 'confidence',
      header: t('inbox_ops.confidence', 'Confidence'),
      cell: ({ row }) => <ConfidenceBadge value={row.original.confidence} />,
    },
    {
      accessorKey: 'receivedAt',
      header: t('inbox_ops.received_at', 'Received'),
      cell: ({ row }) => {
        const dateStr = row.original.receivedAt || row.original.createdAt
        return <span className="text-sm text-muted-foreground">{formatDisplayDateTime(dateStr, locale) ?? ''}</span>
      },
    },
  ], [locale, t])

  const totalCount = counts ? counts.pending + counts.partial + counts.accepted + counts.rejected : null

  const emptyStateContent = proposals.isSuccess && items.length === 0 && totalCount === 0 ? (
    <div className="flex w-full min-w-0 max-w-full flex-col items-center justify-center px-4 py-16 text-center">
      <Inbox className="h-12 w-12 text-muted-foreground mb-4" />
      <h2 className="text-lg font-semibold mb-2">{t('inbox_ops.empty.title', 'Forward emails to start')}</h2>
      {settings?.inboxAddress && (
        <div className="mt-4 flex max-w-full flex-wrap items-center justify-center gap-2 bg-muted rounded-lg px-4 py-3">
          <code className="min-w-0 max-w-full break-all text-sm font-mono">{settings.inboxAddress}</code>
          <Button type="button" variant="outline" size="sm" onClick={handleCopyAddress}>
            <Copy className="h-4 w-4" />
            {copied ? t('inbox_ops.settings.copied', 'Copied') : t('inbox_ops.settings.copy', 'Copy')}
          </Button>
        </div>
      )}
      <ol className="mt-6 w-full max-w-lg text-sm text-muted-foreground text-left space-y-2">
        <li>1. {t('inbox_ops.empty.step1', 'Forward any email thread to this address')}</li>
        <li>2. {t('inbox_ops.empty.step2', "We'll analyze it and propose actions")}</li>
        <li>3. {t('inbox_ops.empty.step3', 'Review and accept with one click')}</li>
      </ol>
    </div>
  ) : undefined

  return (
    <Page>
      <PageBody>
        {proposals.isError ? (
          <ErrorMessage label={t('inbox_ops.flash.load_failed', 'Failed to load proposals')} />
        ) : null}
        <DataTable<ProposalRow>
          stickyActionsColumn
          title={t('inbox_ops.title', 'AI Inbox Actions')}
        titleHeadingLevel={1}
          refreshButton={{
            label: t('inbox_ops.list.actions.refresh', 'Refresh'),
            onRefresh: handleRefresh,
          }}
          actions={(
            <div className="flex items-center gap-2">
              {settings?.inboxAddress && (
                <Button type="button" variant="outline" size="sm" onClick={handleCopyAddress}>
                  <Copy className="h-4 w-4" />
                  <span className="hidden md:inline ml-1">
                    {copied ? t('inbox_ops.settings.copied', 'Copied') : t('inbox_ops.settings.copy', 'Copy')}
                  </span>
                </Button>
              )}
              <Button variant="outline" size="sm" asChild>
                <Link href="/backend/inbox-ops/settings">
                  <Settings className="h-4 w-4" />
                  <span className="hidden md:inline ml-1">{t('inbox_ops.list.actions.settings', 'Settings')}</span>
                </Link>
              </Button>
            </div>
          )}
          columns={columns}
          data={items}
          searchValue={search}
          onSearchChange={(value) => { setSearch(value); setPage(1) }}
          searchPlaceholder={t('inbox_ops.list.searchPlaceholder', 'Search proposals...')}
          filters={filters}
          filterValues={filterValues}
          onFiltersApply={handleFiltersApply}
          onFiltersClear={handleFiltersClear}
          onRowClick={(row) => router.push(`/backend/inbox-ops/proposals/${row.id}`)}
          rowActions={(row) => (
            <RowActions items={[
              {
                id: 'view',
                label: t('inbox_ops.list.actions.view', 'View'),
                onSelect: () => router.push(`/backend/inbox-ops/proposals/${row.id}`),
              },
              ...(row.status === 'pending' || row.status === 'partial' ? [{
                id: 'reject',
                label: t('inbox_ops.list.actions.reject', 'Reject'),
                destructive: true,
                onSelect: () => handleRejectProposal(row.id),
              }] : []),
            ]} />
          )}
          pagination={{
            page,
            pageSize,
            total,
            totalPages: Math.ceil(total / pageSize),
            totalIsCapped,
            onPageChange: setPage,
          }}
          isLoading={proposals.isFetching}
          emptyState={emptyStateContent}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
