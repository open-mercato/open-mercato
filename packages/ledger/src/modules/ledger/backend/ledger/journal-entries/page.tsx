'use client'

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Plus } from 'lucide-react'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { loadFiscalPeriodOptions, loadLedgerAccountOptions } from '../../lib/optionLoaders'
import { loadOrganizationListPage } from '../../lib/organizationList'
import { useSelectedOrganizationId } from '../../lib/selectedOrganization'

// Read-only list — no create/edit/delete anywhere on this page. Entries are
// only ever produced by `postJournalEntry` / `reverseJournalEntry` (see
// api/journal-entries/route.ts's own header comment).
type JournalEntryRow = {
  id: string
  sequenceNumber: number
  postedAt: string
  operationDate: string
  documentType: string | null
  documentNumber: string | null
  description: string
  type: 'NORMAL' | 'OPENING' | 'CLOSING' | 'REVERSAL'
  currencyId: string
  referenceType: string | null
  referenceId: string | null
  organizationId: string
}

const TYPE_BADGE_VARIANT: Record<JournalEntryRow['type'], 'default' | 'secondary' | 'destructive'> = {
  NORMAL: 'default',
  OPENING: 'secondary',
  CLOSING: 'secondary',
  REVERSAL: 'destructive',
}

/**
 * Translates a journal entry's `type` for display — the type badge and
 * filter options previously showed the raw NORMAL/OPENING/CLOSING/REVERSAL
 * enum value untranslated. Written as a switch over literal key strings
 * (not a template-literal lookup) so the repo's `i18n-check-usage`
 * key-extraction scan can find each key.
 */
function journalEntryTypeLabel(type: JournalEntryRow['type'], t: TranslateFn): string {
  switch (type) {
    case 'NORMAL':
      return t('ledger.journal_entries.type.normal', 'Normal')
    case 'OPENING':
      return t('ledger.journal_entries.type.opening', 'Opening')
    case 'CLOSING':
      return t('ledger.journal_entries.type.closing', 'Closing')
    case 'REVERSAL':
      return t('ledger.journal_entries.type.reversal', 'Reversal')
    default:
      return type
  }
}

export default function JournalEntriesPage() {
  const t = useT()
  const [rows, setRows] = React.useState<JournalEntryRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  const [filters, setFilters] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const scopeVersion = useOrganizationScopeVersion()
  const organizationId = useSelectedOrganizationId()
  const { payload } = useBackendChrome()
  const canPost =
    hasFeature(payload?.grantedFeatures, 'ledger.entries.post') && hasFeature(payload?.grantedFeatures, 'ledger.accounts.view')

  React.useEffect(() => {
    if (organizationId === undefined) return
    const selectedOrganizationId = organizationId
    let cancelled = false
    async function load() {
      setIsLoading(true)
      try {
        const params = new URLSearchParams()
        if (filters.accountId) params.set('accountId', String(filters.accountId))
        if (filters.periodId) params.set('periodId', String(filters.periodId))
        if (filters.type) params.set('type', String(filters.type))

        const result = await loadOrganizationListPage<JournalEntryRow>('/api/ledger/journal-entries', params, selectedOrganizationId, page, 50)
        if (!result.ok) {
          flash(t('ledger.journal_entries.list.error.load', 'Failed to load journal entries'), 'error')
          return
        }
        if (!cancelled) {
          setRows(result.items)
          setTotal(result.total)
          setTotalPages(result.totalPages)
          setTotalIsCapped(result.totalIsCapped)
        }
      } catch {
        if (!cancelled) flash(t('ledger.journal_entries.list.error.load', 'Failed to load journal entries'), 'error')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [page, filters, scopeVersion, organizationId, t])

  const columns = React.useMemo<ColumnDef<JournalEntryRow>[]>(
    () => [
      {
        accessorKey: 'sequenceNumber',
        header: t('ledger.journal_entries.list.columns.sequenceNumber', '#'),
        cell: ({ row }) => (
          <Link className="font-mono underline" href={`/backend/ledger/journal-entries/${encodeURIComponent(row.original.id)}`}>
            {row.original.sequenceNumber}
          </Link>
        ),
      },
      {
        accessorKey: 'operationDate',
        header: t('ledger.journal_entries.list.columns.operationDate', 'Operation date'),
      },
      {
        accessorKey: 'type',
        header: t('ledger.journal_entries.list.columns.type', 'Type'),
        cell: ({ row }) => (
          <Badge variant={TYPE_BADGE_VARIANT[row.original.type]}>{journalEntryTypeLabel(row.original.type, t)}</Badge>
        ),
      },
      {
        accessorKey: 'description',
        header: t('ledger.journal_entries.list.columns.description', 'Description'),
      },
      {
        accessorKey: 'documentNumber',
        header: t('ledger.journal_entries.list.columns.documentNumber', 'Document no.'),
        enableSorting: false,
        cell: ({ row }) => row.original.documentNumber || '—',
      },
      {
        accessorKey: 'referenceType',
        header: t('ledger.journal_entries.list.columns.reference', 'Reference'),
        enableSorting: false,
        cell: ({ row }) =>
          row.original.referenceType
            ? `${row.original.referenceType}${row.original.referenceId ? ` (${row.original.referenceId})` : ''}`
            : '—',
      },
      {
        accessorKey: 'postedAt',
        header: t('ledger.journal_entries.list.columns.postedAt', 'Posted at'),
        cell: ({ row }) => new Date(row.original.postedAt).toLocaleString(),
      },
    ],
    [t],
  )

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'accountId',
        label: t('ledger.journal_entries.list.filters.account', 'Account'),
        type: 'combobox',
        loadOptions: (query?: string) => loadLedgerAccountOptions(query, { organizationId }),
      },
      {
        id: 'periodId',
        label: t('ledger.journal_entries.list.filters.period', 'Fiscal period'),
        type: 'combobox',
        loadOptions: (query?: string) => loadFiscalPeriodOptions(query, { organizationId }),
      },
      {
        id: 'type',
        label: t('ledger.journal_entries.list.filters.type', 'Type'),
        type: 'select',
        options: [
          { label: t('ledger.journal_entries.list.filters.all', 'All'), value: '' },
          { label: t('ledger.journal_entries.type.normal', 'Normal'), value: 'NORMAL' },
          { label: t('ledger.journal_entries.type.opening', 'Opening'), value: 'OPENING' },
          { label: t('ledger.journal_entries.type.closing', 'Closing'), value: 'CLOSING' },
          { label: t('ledger.journal_entries.type.reversal', 'Reversal'), value: 'REVERSAL' },
        ],
      },
    ],
    [t, organizationId],
  )

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('ledger.journal_entries.list.title', 'Journal Entries')}
          titleHeadingLevel={1}
          actions={
            canPost ? (
              <Button asChild>
                <Link href="/backend/ledger/journal-entries/create" data-testid="ledger-journal-entries-create">
                  <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
                  {t('ledger.journal_entries.list.actions.create', 'New journal entry')}
                </Link>
              </Button>
            ) : null
          }
          columns={columns}
          data={rows}
          filters={filterDefs}
          filterValues={filters}
          onFiltersApply={(values) => {
            setFilters(values)
            setPage(1)
          }}
          onFiltersClear={() => {
            setFilters({})
            setPage(1)
          }}
          emptyState={<ListEmptyState entityName={t('ledger.journal_entries.list.title', 'Journal Entries')} />}
          pagination={{ page, pageSize: 50, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={isLoading}
        />
      </PageBody>
    </Page>
  )
}
