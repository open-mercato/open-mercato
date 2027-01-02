'use client'

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { DataTable, type BulkAction } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import type { ExpandedState, OnChangeFn } from '@tanstack/react-table'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { KeyIcon } from '@open-mercato/ui/primitives/key-icon'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { FileText, Pencil, Plus, Upload } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeDetail, useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useCurrentUserId } from '@open-mercato/ui/backend/utils/useCurrentUserId'
import { workspaceStorageKey } from '@open-mercato/ui/backend/utils/workspaceStorage'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { DEFAULT_CHART_OF_ACCOUNTS_PL_COUNTS } from '../../../lib/defaultChartOfAccountsCounts'
import {
  buildChartRows,
  countAccounts,
  formatBalance,
  ofOrganization,
  type BalanceMap,
  type ChartAccount,
  type ChartAccountGroup,
  type ChartAccountRow,
  type ChartAccountType,
  type ChartRow,
  type ChartSegment,
} from '../../lib/chartOfAccountsTree'
import { readPendingKey, useChartImport } from '../../lib/accountWriteIntent'
import { readReportAmount, type ReportMoney } from '../../lib/reportAmount'

type PagedPayload<T> = { items?: T[]; total?: number; page?: number; totalPages?: number }

type BalanceState = 'loading' | 'available' | 'not_activated' | 'forbidden' | 'organization_required'

const MAX_PAGES = 50
const BALANCE_CONCURRENCY = 6
const DEFAULT_CHART_COUNTS = DEFAULT_CHART_OF_ACCOUNTS_PL_COUNTS

async function loadAll<T>(path: string): Promise<{ ok: boolean; items: T[]; truncated: boolean }> {
  const items: T[] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes('?') ? '&' : '?'
    const call = await apiCall<PagedPayload<T>>(`${path}${separator}page=${page}&pageSize=100`)
    if (!call.ok) return { ok: false, items, truncated: false }
    items.push(...(call.result?.items ?? []))
    const totalPages = call.result?.totalPages ?? 1
    if (page >= totalPages) return { ok: true, items, truncated: false }
  }
  return { ok: true, items, truncated: true }
}

function pluralCategory(count: number, locale: string): Intl.LDMLPluralRule {
  try {
    return new Intl.PluralRules(locale).select(count)
  } catch {
    return count === 1 ? 'one' : 'other'
  }
}

function isSafeUserFacingServerMessage(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (/^\[internal\]/i.test(trimmed)) return false
  if (/^[a-z][a-z0-9_]*_[a-z0-9_]*$/.test(trimmed)) return false
  if (/\n\s*at\s+/.test(trimmed)) return false
  return true
}

function extractDeleteErrorMessage(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const failure = error as { status?: unknown; error?: unknown; message?: unknown }
  const status = typeof failure.status === 'number' ? failure.status : null
  if (status === null || status < 400 || status >= 500) return null
  const rawError = failure.error
  const nestedErrorMessage =
    rawError && typeof rawError === 'object' ? (rawError as { message?: unknown }).message : undefined
  for (const candidate of [rawError, nestedErrorMessage, failure.message]) {
    if (isSafeUserFacingServerMessage(candidate)) return candidate.trim()
  }
  return null
}

export default function LedgerAccountsPage() {
  const t = useT()
  const locale = useLocale()
  const { confirm: confirmDialog, ConfirmDialogElement } = useConfirmDialog()
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'ledger.accounts.manage')
  const canViewBalances = hasFeature(payload?.grantedFeatures, 'ledger.reports.view')
  const reportOrganizationId = payload ? payload.currentOrganization?.id ?? null : undefined

  const [accounts, setAccounts] = React.useState<ChartAccount[]>([])
  const [types, setTypes] = React.useState<ChartAccountType[]>([])
  const [groups, setGroups] = React.useState<ChartAccountGroup[]>([])
  const [truncated, setTruncated] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [loaded, setLoaded] = React.useState(false)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [segment, setSegment] = React.useState<ChartSegment>('all')
  const [search, setSearch] = React.useState('')
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [balances, setBalances] = React.useState<BalanceMap>({})
  const [balanceState, setBalanceState] = React.useState<BalanceState>('loading')
  const [currencyCode, setCurrencyCode] = React.useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = React.useState<ReadonlySet<string>>(() => new Set())
  const [balanceYear, setBalanceYear] = React.useState<number>(() => new Date().getFullYear())
  const scopeVersion = useOrganizationScopeVersion()
  const mutationContextId = 'ledger-accounts-list:mutation'
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: mutationContextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const scopedAccounts = React.useMemo(
    () => (reportOrganizationId === undefined ? [] : ofOrganization(accounts, reportOrganizationId)),
    [accounts, reportOrganizationId],
  )
  const scopedTypes = React.useMemo(
    () => (reportOrganizationId === undefined ? [] : ofOrganization(types, reportOrganizationId)),
    [types, reportOrganizationId],
  )
  const scopedGroups = React.useMemo(
    () => (reportOrganizationId === undefined ? [] : ofOrganization(groups, reportOrganizationId)),
    [groups, reportOrganizationId],
  )
  const chartIsEmpty = loaded && reportOrganizationId !== undefined && scopedAccounts.length === 0 && scopedTypes.length === 0
  const scope = useOrganizationScopeDetail()
  const importSlot = workspaceStorageKey('ledger.accounts.import_default_chart', useCurrentUserId(), scope)
  const pendingImport = Boolean(readPendingKey(importSlot))
  const { loading: importing, submit: submitChartImport } = useChartImport(
    importSlot,
    scope.organizationId,
    t('ledger.idempotency.errors.storageUnavailable', 'Could not save this request for retry. Check your connection and browser storage.'),
  )

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      try {
        const [accountsResult, typesResult, groupsResult] = await Promise.all([
          loadAll<ChartAccount>('/api/ledger/accounts'),
          loadAll<ChartAccountType>('/api/ledger/account-types'),
          loadAll<ChartAccountGroup>('/api/ledger/account-groups'),
        ])
        if (cancelled) return
        if (!accountsResult.ok || !typesResult.ok) {
          flash(t('ledger.accounts.list.error.load', 'Failed to load accounts'), 'error')
          return
        }
        setAccounts(accountsResult.items)
        setTypes(typesResult.items)
        setGroups(groupsResult.ok ? groupsResult.items : [])
        setTruncated(accountsResult.truncated || typesResult.truncated)
        setLoaded(true)
      } catch {
        if (!cancelled) flash(t('ledger.accounts.list.error.load', 'Failed to load accounts'), 'error')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [reloadToken, scopeVersion, t])

  React.useEffect(() => {
    let cancelled = false
    setBalances({})
    if (!canViewBalances) {
      setBalanceState('forbidden')
      return () => { cancelled = true }
    }
    if (reportOrganizationId === null) {
      setBalanceState('organization_required')
      return () => { cancelled = true }
    }
    setBalanceState('loading')
    if (!loaded || reportOrganizationId === undefined || scopedAccounts.length === 0) return () => { cancelled = true }
    const queue = scopedAccounts.map((account) => account.id)
    let notActivated = false
    let currencyId: string | null = null
    async function worker() {
      while (!cancelled && !notActivated && queue.length > 0) {
        const accountId = queue.shift() as string
        try {
          const call = await apiCall<{ balance?: ReportMoney; currencyId?: string; asOf?: string; error?: string }>(
            `/api/ledger/accounts/${encodeURIComponent(accountId)}/balance`,
          )
          if (cancelled) return
          if (call.status === 503 && call.result?.error === 'reporting_not_activated') {
            notActivated = true
            setBalanceState('not_activated')
            return
          }
          if (call.status === 403) {
            notActivated = true
            setBalanceState('forbidden')
            return
          }
          const value = call.ok ? readReportAmount(call.result?.balance) : null
          if (call.ok && call.result?.currencyId && !currencyId) {
            currencyId = call.result.currencyId
            if (call.result.asOf) setBalanceYear(Number(call.result.asOf.slice(0, 4)))
          }
          setBalances((previous) => ({ ...previous, [accountId]: value }))
        } catch {
          if (!cancelled) setBalances((previous) => ({ ...previous, [accountId]: null }))
        }
      }
    }
    Promise.all(Array.from({ length: Math.min(BALANCE_CONCURRENCY, queue.length) }, worker)).then(async () => {
      if (cancelled || notActivated) return
      setBalanceState('available')
      if (!currencyId) return
      try {
        const call = await apiCall<{ items?: Array<{ code?: string }> }>(
          `/api/currencies/currencies?id=${encodeURIComponent(currencyId)}`,
        )
        const code = call.ok ? call.result?.items?.[0]?.code : null
        if (!cancelled && code) setCurrencyCode(code)
      } catch {
      }
    })
    return () => {
      cancelled = true
    }
  }, [loaded, scopedAccounts, canViewBalances, reportOrganizationId])

  const filter = React.useMemo(
    () => ({
      segment,
      search,
      accountTypeId: typeof filterValues.accountTypeId === 'string' ? filterValues.accountTypeId : null,
      accountGroupId: typeof filterValues.accountGroupId === 'string' ? filterValues.accountGroupId : null,
    }),
    [segment, search, filterValues],
  )
  const rows = React.useMemo(
    () => buildChartRows(scopedAccounts, scopedTypes, groups, balances, filter),
    [scopedAccounts, scopedTypes, groups, balances, filter],
  )
  const shownAccounts = countAccounts(rows)

  const expanded = React.useMemo<ExpandedState>(
    () => Object.fromEntries(rows.map((row) => [row.id, !collapsedGroups.has(row.id)])),
    [rows, collapsedGroups],
  )
  const handleExpandedChange = React.useCallback<OnChangeFn<ExpandedState>>(
    (updater) => {
      const next = typeof updater === 'function' ? updater(expanded) : updater
      if (next === true) {
        setCollapsedGroups(new Set())
        return
      }
      if (Object.keys(next).length === 0) return
      setCollapsedGroups(new Set(Object.entries(next).filter(([, isOpen]) => !isOpen).map(([id]) => id)))
    },
    [expanded],
  )
  const showBalances = balanceState !== 'not_activated' && balanceState !== 'forbidden' && balanceState !== 'organization_required'

  const filterDefs = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'accountTypeId',
        label: t('ledger.accounts.list.filters.accountType', 'Account type'),
        type: 'select',
        options: scopedTypes
          .slice()
          .sort((left, right) => left.number.localeCompare(right.number, 'en', { numeric: true }))
          .map((type) => ({ value: type.id, label: `${type.number} ${type.name}` })),
      },
      {
        id: 'accountGroupId',
        label: t('ledger.accounts.list.filters.accountGroup', 'Account group'),
        type: 'select',
        options: scopedGroups
          .slice()
          .sort((left, right) => left.code.localeCompare(right.code, 'en', { numeric: true }))
          .map((group) => ({ value: group.id, label: `${group.code} ${group.name}` })),
      },
    ],
    [t, scopedTypes, scopedGroups],
  )

  const deleteAccount = React.useCallback(
    async (row: ChartAccountRow) => {
      await runMutation({
        operation: async () => {
          const call = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(row.updatedAt),
            () => apiCall('/api/ledger/accounts', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: row.id, organizationId: row.organizationId, tenantId: row.tenantId }),
            }),
          )
          if (!call.ok) {
            const body =
              call.result && typeof call.result === 'object' && !Array.isArray(call.result)
                ? (call.result as Record<string, unknown>)
                : null
            throw Object.assign(new Error('[internal] ledger.accounts.delete failed'), {
              ...(body ?? {}),
              status: call.status,
            })
          }
          return call
        },
        context: {
          formId: mutationContextId,
          resourceKind: 'ledger.ledger_account',
          resourceId: row.id,
          retryLastMutation,
        },
        mutationPayload: { id: row.id },
      })
    },
    [mutationContextId, retryLastMutation, runMutation],
  )

  const handleDelete = React.useCallback(
    async (row: ChartAccountRow) => {
      const confirmed = await confirmDialog({
        title: t('ledger.accounts.list.confirmDelete', 'Delete account {{number}}?', { number: row.number }),
        variant: 'destructive',
      })
      if (!confirmed) return
      try {
        await deleteAccount(row)
        flash(t('ledger.accounts.flash.deleted', 'Account deleted'), 'success')
        setReloadToken((token) => token + 1)
      } catch (error) {
        if (surfaceRecordConflict(error, t, { onRefresh: () => setReloadToken((token) => token + 1) })) return
        const serverMessage = extractDeleteErrorMessage(error)
        flash(serverMessage ?? t('ledger.accounts.flash.deleteError', 'Could not delete this account'), 'error')
      }
    },
    [t, confirmDialog, deleteAccount],
  )

  const handleImportDefaultChartOfAccounts = React.useCallback(async () => {
    const version = getCurrentOrganizationScopeVersion()
    const isCurrent = () => version === getCurrentOrganizationScopeVersion()
    const confirmed = readPendingKey(importSlot) || await confirmDialog({
      title: t('ledger.accounts.list.confirmImport', 'Import the default chart of accounts?'),
      description: t(
        'ledger.accounts.list.confirmImportDescription',
        'This creates the default Polish chart-of-accounts template ({{typeCount}} account types, {{accountCount}} accounts). It can only run while your chart of accounts is empty.',
        DEFAULT_CHART_COUNTS,
      ),
    })
    if (!confirmed || !isCurrent()) return

    try {
      const result = await runMutation({
        isCurrent,
        operation: () => submitChartImport(),
        context: {
          formId: mutationContextId,
          resourceKind: 'ledger.chart_of_accounts_import',
          resourceId: '',
          retryLastMutation,
        },
      })

      if (!isCurrent()) return
      flash(
        result === null
          ? t('ledger.accounts.flash.importConfirmed', 'The previous chart import succeeded.')
          : t('ledger.accounts.flash.imported', 'Imported {{typeCount}} account types and {{accountCount}} accounts', {
              typeCount: result.createdAccountTypeCount,
              accountCount: result.createdAccountCount,
            }),
        'success',
      )
      setReloadToken((token) => token + 1)
    } catch (error) {
      if (!isCurrent()) return
      setReloadToken((token) => token + 1)
      const failure = error as { error?: unknown; message?: unknown } | null
      const serverMessage = typeof failure?.error === 'string' && failure.error.startsWith('idempotency_')
        ? failure.message
        : failure?.error
      if (typeof serverMessage === 'string' && serverMessage.length > 0) {
        flash(serverMessage, 'error')
        return
      }
      const message = error instanceof TypeError
        ? t('ledger.idempotency.errors.outcomeUnknown', 'The outcome of the original request is not known yet. Retry later with the same Idempotency-Key.')
        : t('ledger.accounts.flash.importError', 'Could not import the default chart of accounts')
      flash(message, 'error')
    }
  }, [t, confirmDialog, mutationContextId, retryLastMutation, runMutation, importSlot, submitChartImport])

  const bulkActions = React.useMemo<BulkAction<ChartRow>[] | undefined>(
    () =>
      canManage
        ? [
            {
              id: 'delete',
              label: t('ledger.accounts.list.bulk.delete', 'Delete selected'),
              destructive: true,
              onExecute: async (selected) => {
                const targets = selected.filter((row): row is ChartAccountRow => row.kind === 'account')
                if (targets.length === 0) return false
                const confirmed = await confirmDialog({
                  title: t('ledger.accounts.list.bulk.confirmDelete', 'Delete {{count}} selected accounts?', { count: targets.length }),
                  variant: 'destructive',
                })
                if (!confirmed) return false
                let failed = 0
                for (const row of targets) {
                  try {
                    await deleteAccount(row)
                  } catch {
                    failed += 1
                  }
                }
                setReloadToken((token) => token + 1)
                if (failed > 0) {
                  flash(t('ledger.accounts.list.bulk.deletePartial', '{{failed}} of {{count}} accounts could not be deleted', { failed, count: targets.length }), 'error')
                  return false
                }
                flash(t('ledger.accounts.list.bulk.deleted', 'Deleted {{count}} accounts', { count: targets.length }), 'success')
                return true
              },
            },
          ]
        : undefined,
    [canManage, t, confirmDialog, deleteAccount],
  )

  const accountCountLabel = React.useCallback(
    (count: number) =>
      t(`ledger.accounts.list.accountCount.${pluralCategory(count, locale)}`, '{{count}} accounts', { count }),
    [t, locale],
  )

  const balanceHeader = currencyCode
    ? t('ledger.accounts.list.columns.balanceIn', 'Balance {{currency}}', { currency: currencyCode })
    : t('ledger.accounts.list.columns.balance', 'Balance')

  const columns = React.useMemo<ColumnDef<ChartRow>[]>(() => {
    const renderAmount = (value: string | null | undefined, strong: boolean) => {
      if (value === undefined) return <span className="text-muted-foreground">…</span>
      if (value === null) return <span className="text-muted-foreground">—</span>
      return <span className={strong ? 'font-medium' : undefined}>{formatBalance(value, locale)}</span>
    }
    const list: ColumnDef<ChartRow>[] = [
      {
        id: 'account',
        meta: { truncate: false },
        accessorKey: 'number',
        header: t('ledger.accounts.list.columns.account', 'Account'),
        cell: ({ row }) => {
          const data = row.original
          if (data.kind === 'type') {
            return <span className="whitespace-nowrap font-medium">{`${data.number} ${data.name}`}</span>
          }
          const label = data.description ? `${data.number} ${data.description}` : data.number
          return canManage ? (
            <Link href={`/backend/ledger/accounts/${encodeURIComponent(data.id)}`} className="whitespace-nowrap text-primary hover:underline">
              {label}
            </Link>
          ) : (
            <span className="whitespace-nowrap">{label}</span>
          )
        },
      },
    ]
    if (showBalances) {
      list.push({
        id: 'balance',
        header: () => <span className="block text-right">{balanceHeader}</span>,
        cell: ({ row }) => (
          <span className="block text-right tabular-nums">
            {renderAmount(row.original.balance, row.original.kind === 'type')}
          </span>
        ),
      })
    }
    list.push(
      {
        id: 'accountType',
        meta: { truncate: false },
        header: t('ledger.accounts.list.columns.accountType', 'Account type'),
        cell: ({ row }) => {
          const data = row.original
          if (data.kind === 'type') {
            return <span className="whitespace-nowrap text-muted-foreground">{accountCountLabel(data.accountCount)}</span>
          }
          return <span className="whitespace-nowrap text-muted-foreground">{data.groupName ?? data.typeName}</span>
        },
      },
      {
        id: 'normalBalance',
        header: t('ledger.accounts.list.columns.normalBalance', 'Balance side'),
        cell: ({ row }) => {
          const data = row.original
          if (data.kind === 'type' || !data.normalBalance) return null
          return (
            <span className="text-muted-foreground">
              {data.normalBalance === 'DEBIT'
                ? t('ledger.accounts.list.normalBalance.debit', 'Debit')
                : t('ledger.accounts.list.normalBalance.credit', 'Credit')}
            </span>
          )
        },
      },
      {
        id: 'status',
        header: t('ledger.accounts.list.columns.status', 'Status'),
        cell: ({ row }) =>
          row.original.kind === 'account' ? (
            <StatusBadge variant="success" dot>
              {t('ledger.accounts.list.status.active', 'Active')}
            </StatusBadge>
          ) : null,
      },
      {
        id: 'edit',
        header: () => <span className="sr-only">{t('common.edit', 'Edit')}</span>,
        cell: ({ row }) =>
          row.original.kind === 'account' && canManage ? (
            <div className="flex justify-center">
              <IconButton asChild variant="outline" aria-label={t('common.edit', 'Edit')}>
                <Link href={`/backend/ledger/accounts/${encodeURIComponent(row.original.id)}`}>
                  <Pencil aria-hidden="true" />
                </Link>
              </IconButton>
            </div>
          ) : null,
      },
    )
    return list.map((column) => ({ ...column, enableSorting: false }))
  }, [t, locale, canManage, showBalances, balanceHeader, accountCountLabel])

  const hasActiveFilters = Boolean(search.trim()) || segment !== 'all' || Boolean(filter.accountTypeId) || Boolean(filter.accountGroupId)

  return (
    <Page>
      <PageHeader
        appearance="page"
        title={t('ledger.accounts.list.title', 'Chart of Accounts')}
        description={t('ledger.accounts.list.subtitle', 'Account structure and balances in fiscal year {{year}}', { year: balanceYear })}
        leading={(
          <KeyIcon size={48}>
            <FileText aria-hidden="true" />
          </KeyIcon>
        )}
        actions={
          canManage ? (
            <>
              {chartIsEmpty || pendingImport ? (
                <Button type="button" variant="outline" onClick={handleImportDefaultChartOfAccounts} disabled={importing} aria-busy={importing}>
                  {importing ? <Spinner size="sm" /> : <Upload className="size-4" />}
                  {pendingImport
                    ? t('ledger.accounts.list.actions.retryImport', 'Retry chart import')
                    : t('ledger.accounts.list.actions.importDefault', 'Import default chart of accounts')}
                </Button>
              ) : null}
              <Button asChild>
                <Link href="/backend/ledger/accounts/create">
                  <Plus className="mr-2 h-4 w-4" />
                  {t('ledger.accounts.list.actions.create', 'New account')}
                </Link>
              </Button>
            </>
          ) : undefined
        }
      />
      <PageBody>
        <DataTable<ChartRow>
          title={(
            <SegmentedControl
              size="sm"
              value={segment}
              onValueChange={(next) => setSegment(next as ChartSegment)}
              aria-label={t('ledger.accounts.list.segments.label', 'Account side')}
            >
              <SegmentedControlItem value="all">{t('ledger.accounts.list.segments.all', 'All')}</SegmentedControlItem>
              <SegmentedControlItem value="debit">{t('ledger.accounts.list.segments.debit', 'Debit')}</SegmentedControlItem>
              <SegmentedControlItem value="credit">{t('ledger.accounts.list.segments.credit', 'Credit')}</SegmentedControlItem>
            </SegmentedControl>
          )}
          columns={columns}
          data={rows}
          getSubRows={(row) => (row.kind === 'type' ? row.subRows : undefined)}
          expanded={expanded}
          onExpandedChange={handleExpandedChange}
          sortable={false}
          searchValue={search}
          onSearchChange={setSearch}
          searchAlign="right"
          searchPlaceholder={t('ledger.accounts.list.searchPlaceholder', 'Search accounts…')}
          filters={filterDefs}
          filterValues={filterValues}
          onFiltersApply={(values) => setFilterValues(values)}
          onFiltersClear={() => setFilterValues({})}
          bulkActions={bulkActions}
          rowActions={(row) =>
            row.kind === 'account' && canManage ? (
              <RowActions
                items={[{ id: 'delete', label: t('common.delete'), destructive: true, onSelect: () => handleDelete(row) }]}
              />
            ) : null
          }
          emptyState={
            loaded && accounts.length === 0 && !hasActiveFilters ? (
              <ListEmptyState
                entityName={t('ledger.accounts.list.title', 'Chart of Accounts')}
                createHref={canManage ? '/backend/ledger/accounts/create' : undefined}
                createLabel={t('ledger.accounts.list.actions.create', 'New account')}
              />
            ) : (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t('ledger.accounts.list.emptyFiltered', 'No results. Change the filters or the search.')}
              </p>
            )
          }
          isLoading={isLoading}
        />
        <div className="flex flex-col gap-2 pt-4 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <span>
            {t(`ledger.accounts.list.footer.shown.${pluralCategory(shownAccounts, locale)}`, 'Showing {{count}} accounts', { count: shownAccounts })}
          </span>
          <span>
            {truncated
              ? t('ledger.accounts.list.footer.truncated', 'Only the first accounts are shown')
              : t('ledger.accounts.list.footer.allResults', 'All results')}
          </span>
        </div>
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
