'use client'

import * as React from 'react'
import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { ListEmptyState } from '@open-mercato/ui/backend/filters/ListEmptyState'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Plus, Upload } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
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
import type { FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { loadLedgerAccountTypeLabelsByIds } from '../../lib/optionLoaders'
import { DEFAULT_CHART_OF_ACCOUNTS_PL_COUNTS } from '../../../lib/defaultChartOfAccountsCounts'
import { readPendingKey, useChartImport } from '../../lib/accountWriteIntent'

type LedgerAccountRow = {
  id: string
  number: string
  accountTypeId: string
  description: string | null
  organizationId: string
  tenantId: string
  createdAt: string | null
  updatedAt: string | null
}

type ResponsePayload = {
  items: LedgerAccountRow[]
  total: number
  page: number
  totalPages: number
  totalIsCapped?: boolean
}

type TotalOnlyPayload = { total?: number }

// Shown in the import confirmation. Taken from the template's own counts so the
// text cannot drift from what the import creates (it did, in de/es/ko, when
// the counts were literals in each locale).
const DEFAULT_CHART_COUNTS = DEFAULT_CHART_OF_ACCOUNTS_PL_COUNTS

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
  const { confirm: confirmDialog, ConfirmDialogElement } = useConfirmDialog()
  // The create/edit pages already require `ledger.accounts.manage` at the
  // route level, but this list page only requires `ledger.accounts.view`
  // (correctly — view-only users should see the chart of accounts). It was
  // rendering New/Edit/Delete to those same view-only users with no
  // client-side check, so the only thing stopping them was hitting the
  // gated page after the fact.
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'ledger.accounts.manage')
  const [rows, setRows] = React.useState<LedgerAccountRow[]>([])
  const [page, setPage] = React.useState(1)
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [totalIsCapped, setTotalIsCapped] = React.useState(false)
  // Whether the chart has no accounts, taken from the last *unsearched* load
  // (a search that matches nothing says nothing about the chart), and whether
  // it has no account types, from `GET /api/ledger/account-types?pageSize=1`.
  // Each is `null` until its read answers. The import command refuses with a
  // 409 when either total is nonzero, so the button is offered only when both
  // reads answered zero (PR #6439 review, point 1; spec R3: a chart with types
  // but no accounts is a normal state while building one by hand).
  const [noAccounts, setNoAccounts] = React.useState<boolean | null>(null)
  const [noAccountTypes, setNoAccountTypes] = React.useState<boolean | null>(null)
  const chartIsEmpty = noAccounts === true && noAccountTypes === true
  const scope = useOrganizationScopeDetail()
  const importSlot = workspaceStorageKey('ledger.accounts.import_default_chart', useCurrentUserId(), scope)
  const pendingImport = Boolean(readPendingKey(importSlot))
  const { loading: importing, submit: submitChartImport } = useChartImport(
    importSlot,
    scope.organizationId,
    t('ledger.idempotency.errors.storageUnavailable', 'Could not save this request for retry. Check your connection and browser storage.'),
  )
  const [search, setSearch] = React.useState('')
  const [filters] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [refLabels, setRefLabels] = React.useState<Record<string, string>>({})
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

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      if (!search) setNoAccounts(null)
      try {
        const params = new URLSearchParams()
        params.set('page', String(page))
        params.set('pageSize', '50')
        if (search) params.set('search', search)

        const fallback: ResponsePayload = { items: [], total: 0, page, totalPages: 1 }
        const call = await apiCall<ResponsePayload>(`/api/ledger/accounts?${params.toString()}`, undefined, {
          fallback,
        })
        if (!call.ok) {
          flash(t('ledger.accounts.list.error.load', 'Failed to load accounts'), 'error')
          return
        }
        const payload = call.result ?? fallback
        if (!cancelled) {
          const items = Array.isArray(payload.items) ? payload.items : []
          setRows(items)
          setTotal(payload.total || 0)
          setTotalPages(payload.totalPages || 1)
          setTotalIsCapped(payload.totalIsCapped === true)
          if (!search) setNoAccounts((payload.total || 0) === 0)

          // Resolve `accountTypeId` to a human-readable label for the column
          // below, batched into one request via `?ids=` (raw UUIDs were shown
          // before). Best-effort: on failure the column keeps showing the raw id.
          const accountTypeIds = [...new Set(items.map((row) => row.accountTypeId).filter(Boolean))]
          if (accountTypeIds.length) {
            loadLedgerAccountTypeLabelsByIds(accountTypeIds)
              .then((typeLabels) => {
                if (!cancelled) setRefLabels((prev) => ({ ...prev, ...typeLabels }))
              })
              .catch(() => {
                // Best-effort only — the column falls back to the raw id.
              })
          }
        }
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
  }, [page, search, filters, reloadToken, scopeVersion, t])

  React.useEffect(() => {
    let cancelled = false
    setNoAccountTypes(null)
    if (!canManage) return () => {
      cancelled = true
    }
    async function loadAccountTypesTotal() {
      try {
        const call = await apiCall<TotalOnlyPayload>('/api/ledger/account-types?pageSize=1')
        if (!cancelled && call.ok) setNoAccountTypes((call.result?.total ?? 0) === 0)
      } catch {
        // Unknown total: the import action stays hidden.
      }
    }
    loadAccountTypesTotal()
    return () => {
      cancelled = true
    }
  }, [canManage, reloadToken, scopeVersion])

  const handleDelete = React.useCallback(
    async (row: LedgerAccountRow) => {
      const confirmed = await confirmDialog({
        title: t('ledger.accounts.list.confirmDelete', 'Delete account {{number}}?', { number: row.number }),
        variant: 'destructive',
      })
      if (!confirmed) return

      try {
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

        flash(t('ledger.accounts.flash.deleted', 'Account deleted'), 'success')
        setReloadToken((token) => token + 1)
      } catch (error) {
        if (surfaceRecordConflict(error, t, { onRefresh: () => setReloadToken((token) => token + 1) })) return
        const serverMessage = extractDeleteErrorMessage(error)
        flash(serverMessage ?? t('ledger.accounts.flash.deleteError', 'Could not delete this account'), 'error')
      }
    },
    [t, confirmDialog, mutationContextId, retryLastMutation, runMutation],
  )

  // `ledger.importDefaultChartOfAccounts` bulk-creates both `LedgerAccountType`
  // and `LedgerAccount` rows in one call, so it is guarded as its own
  // `ledger.chart_of_accounts_import` resource kind rather than either
  // entity's own CRUD resource kind (see
  // `api/accounts/import-default-chart-of-accounts/route.ts`'s own doc
  // comment). There is no per-row `resourceId` for this page-level action.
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
      // The command's own refusal (e.g. a non-empty chart of accounts) comes
      // back as `{ error: '<translated message>' }` with a 409 status (see
      // the route's own doc comment) — surface that message verbatim rather
      // than a generic one, per the spec's Backend Pages section.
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

  const columns = React.useMemo<ColumnDef<LedgerAccountRow>[]>(
    () => [
      {
        accessorKey: 'number',
        header: t('ledger.accounts.list.columns.number', 'Number'),
        cell: ({ row }) => <span className="font-mono font-medium">{row.original.number}</span>,
      },
      {
        accessorKey: 'accountTypeId',
        header: t('ledger.accounts.list.columns.accountType', 'Account type'),
        enableSorting: false,
        cell: ({ row }) => {
          const id = row.original.accountTypeId
          const label = refLabels[id]
          return label ? (
            <span title={id}>{label}</span>
          ) : (
            <span className="font-mono text-xs text-muted-foreground" title={id}>{id}</span>
          )
        },
      },
      {
        accessorKey: 'description',
        header: t('ledger.accounts.list.columns.description', 'Description'),
        cell: ({ row }) => row.original.description || '—',
      },
      {
        accessorKey: 'createdAt',
        header: t('ledger.accounts.list.columns.createdAt', 'Created'),
        cell: ({ row }) => (row.original.createdAt ? new Date(row.original.createdAt).toLocaleString() : '—'),
      },
    ],
    [t, refLabels],
  )

  return (
    <Page>
      <PageBody>
        <DataTable
          title={t('ledger.accounts.list.title', 'Chart of Accounts')}
          titleHeadingLevel={1}
          columns={columns}
          data={rows}
          searchValue={search}
          onSearchChange={(value) => {
            setSearch(value)
            setPage(1)
          }}
          searchPlaceholder={t('ledger.accounts.list.searchPlaceholder', 'Search accounts…')}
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
          rowActions={(row) => (
            <RowActions
              items={canManage ? [
                { id: 'edit', label: t('common.edit'), href: `/backend/ledger/accounts/${encodeURIComponent(row.id)}` },
                { id: 'delete', label: t('common.delete'), destructive: true, onSelect: () => handleDelete(row) },
              ] : []}
            />
          )}
          emptyState={(
            <ListEmptyState
              entityName={t('ledger.accounts.list.title', 'Chart of Accounts')}
              createHref={canManage ? '/backend/ledger/accounts/create' : undefined}
              createLabel={t('ledger.accounts.list.actions.create', 'New account')}
            />
          )}
          pagination={{ page, pageSize: 50, total, totalPages, totalIsCapped, onPageChange: setPage }}
          isLoading={isLoading}
        />
      </PageBody>
      {ConfirmDialogElement}
    </Page>
  )
}
