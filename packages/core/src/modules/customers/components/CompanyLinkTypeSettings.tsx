"use client"

import * as React from 'react'
import type { SortingState } from '@tanstack/react-table'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  COMPANY_LINK_TYPE_SETTINGS_ANCHOR,
  type CompanyLinkDependencyType,
  type CompanyLinkTypeOption,
  isCompanyLinkRuleRejection,
  readCompanyLinkErrorCode,
  reportCompanyLinkFailure,
} from './detail/companyLinkTypes'
import { COMPANY_LINK_TYPES_ENDPOINT, loadAllCompanyLinkTypes } from './detail/loadCompanyLinkTypes'

type DialogState = { open: boolean } & ({ mode: 'create' } | { mode: 'edit'; entry: CompanyLinkTypeOption })

const CLOSED_DIALOG: DialogState = { open: false, mode: 'create' }
const HASH_SCROLL_RETRY_DELAYS_MS = [100, 350, 1000] as const

type FormState = {
  name: string
  dependencyType: CompanyLinkDependencyType
  parentLabel: string
  childLabel: string
}

const EMPTY_FORM: FormState = { name: '', dependencyType: 'equal', parentLabel: '', childLabel: '' }
const PAGE_SIZE = 50
const DEFAULT_SORTING: SortingState = [{ id: 'name', desc: false }]
const DUPLICATE_NAME_CODE = 'company_link_type_duplicate_name'

function compareTypes(
  left: CompanyLinkTypeOption,
  right: CompanyLinkTypeOption,
  columnId: string,
  dependencyLabels: Record<CompanyLinkDependencyType, string>,
): number {
  if (columnId === 'usageCount') return left.usageCount - right.usageCount
  if (columnId === 'dependencyType') {
    return dependencyLabels[left.dependencyType].localeCompare(dependencyLabels[right.dependencyType], undefined, { sensitivity: 'base' })
  }
  return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' })
}

export default function CompanyLinkTypeSettings(): React.ReactElement {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const sectionRef = React.useRef<HTMLElement | null>(null)
  const [types, setTypes] = React.useState<CompanyLinkTypeOption[]>([])
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [search, setSearch] = React.useState('')
  const [sorting, setSorting] = React.useState<SortingState>(DEFAULT_SORTING)
  const [page, setPage] = React.useState(1)
  const [dialog, setDialog] = React.useState<DialogState>(CLOSED_DIALOG)
  const [form, setForm] = React.useState<FormState>(EMPTY_FORM)
  const [nameError, setNameError] = React.useState<string | null>(null)
  const [submitting, setSubmitting] = React.useState(false)

  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'customers-company-link-type-settings',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const mutationContext = React.useMemo(
    () => ({ formId: 'customers-company-link-type-settings', resourceKind: 'customers.company_link_type', retryLastMutation }),
    [retryLastMutation],
  )

  const loadRequestRef = React.useRef(0)

  const loadTypes = React.useCallback(async () => {
    const requestId = ++loadRequestRef.current
    setLoading(true)
    setLoadError(null)
    const loadFailed = t('customers.companyLinkTypes.errors.loadFailed', 'Failed to load relationship types.')
    try {
      const loaded = await loadAllCompanyLinkTypes({ errorMessage: loadFailed })
      if (requestId !== loadRequestRef.current) return
      setTypes(loaded)
    } catch (error) {
      if (requestId !== loadRequestRef.current) return
      reportCompanyLinkFailure('customers.company_link_types_load_failed', error)
      setTypes([])
      setLoadError(error instanceof Error && error.message.trim() ? error.message : loadFailed)
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false)
    }
  }, [t])

  React.useEffect(() => {
    void loadTypes()
  }, [loadTypes, scopeVersion])

  React.useEffect(() => {
    if (typeof window === 'undefined' || window.location.hash !== `#${COMPANY_LINK_TYPE_SETTINGS_ANCHOR}`) return
    const scrollToSection = () => sectionRef.current?.scrollIntoView?.({ block: 'start' })
    scrollToSection()
    const timeoutIds = HASH_SCROLL_RETRY_DELAYS_MS.map((delay) => window.setTimeout(scrollToSection, delay))
    return () => timeoutIds.forEach((timeoutId) => window.clearTimeout(timeoutId))
  }, [])

  const closeDialog = React.useCallback(() => setDialog((current) => ({ ...current, open: false })), [])

  const reportError = React.useCallback(
    (error: unknown, fallback: string, code: string) => {
      const refreshAfterConflict = () => {
        closeDialog()
        void loadTypes()
      }
      if (surfaceRecordConflict(error, t, { onRefresh: refreshAfterConflict })) return
      if (!isCompanyLinkRuleRejection(error)) reportCompanyLinkFailure(code, error)
      flash(error instanceof Error && error.message.trim() ? error.message : fallback, 'error')
    },
    [closeDialog, loadTypes, t],
  )

  const openCreate = React.useCallback(() => {
    setForm(EMPTY_FORM)
    setNameError(null)
    setDialog({ open: true, mode: 'create' })
  }, [])

  const openEdit = React.useCallback((entry: CompanyLinkTypeOption) => {
    setForm({
      name: entry.name,
      dependencyType: entry.dependencyType,
      parentLabel: entry.parentLabel ?? '',
      childLabel: entry.childLabel ?? '',
    })
    setNameError(null)
    setDialog({ open: true, mode: 'edit', entry })
  }, [])

  const isParentChild = form.dependencyType === 'parent_child'
  const canSubmit =
    form.name.trim().length > 0 && (!isParentChild || (form.parentLabel.trim().length > 0 && form.childLabel.trim().length > 0))

  const handleSubmit = React.useCallback(async () => {
    if (!dialog.open || !canSubmit || submitting) return
    const payload = {
      name: form.name.trim(),
      dependencyType: form.dependencyType,
      parentLabel: isParentChild ? form.parentLabel.trim() : null,
      childLabel: isParentChild ? form.childLabel.trim() : null,
    }
    const failure =
      dialog.mode === 'create'
        ? t('customers.companyLinkTypes.errors.createFailed', 'Failed to create the relationship type.')
        : t('customers.companyLinkTypes.errors.updateFailed', 'Failed to update the relationship type.')
    setSubmitting(true)
    setNameError(null)
    try {
      await runMutation({
        operation: async () => {
          const request = () =>
            apiCall(COMPANY_LINK_TYPES_ENDPOINT, {
              method: dialog.mode === 'create' ? 'POST' : 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(dialog.mode === 'create' ? payload : { id: dialog.entry.id, ...payload }),
            })
          const res =
            dialog.mode === 'create'
              ? await request()
              : await withScopedApiRequestHeaders(buildOptimisticLockHeader(dialog.entry.updatedAt), request)
          if (!res.ok) await raiseCrudError(res.response, failure)
        },
        context: mutationContext,
        mutationPayload: { action: dialog.mode, ...payload },
      })
      flash(
        dialog.mode === 'create'
          ? t('customers.companyLinkTypes.flash.created', 'Relationship type created')
          : t('customers.companyLinkTypes.flash.updated', 'Relationship type updated'),
        'success',
      )
      closeDialog()
      await loadTypes()
    } catch (error) {
      if (readCompanyLinkErrorCode(error) === DUPLICATE_NAME_CODE) {
        setNameError(
          error instanceof Error && error.message.trim()
            ? error.message
            : t('customers.companyLinkTypes.errors.duplicateName', 'A relationship type with this name already exists.'),
        )
        return
      }
      reportError(error, failure, 'customers.company_link_type_save_failed')
    } finally {
      setSubmitting(false)
    }
  }, [canSubmit, closeDialog, dialog, form, isParentChild, loadTypes, mutationContext, reportError, runMutation, submitting, t])

  const handleDelete = React.useCallback(
    async (entry: CompanyLinkTypeOption) => {
      if (entry.usageCount > 0) {
        await confirm({
          title: t('customers.companyLinkTypes.inUse.title', 'Relationship type is in use'),
          text: t(
            'customers.companyLinkTypes.inUse.text',
            '"{{name}}" is in use (relationships: {{count}}). Remove them or change their type before deleting it.',
            { name: entry.name, count: entry.usageCount },
          ),
          confirmText: false,
          cancelText: t('customers.companyLinkTypes.inUse.close', 'Close'),
        })
        void loadTypes()
        return
      }
      const confirmed = await confirm({
        title: t('customers.companyLinkTypes.confirm.deleteTitle', 'Delete relationship type'),
        text: t('customers.companyLinkTypes.confirm.deleteText', 'Delete the relationship type "{{name}}"?', { name: entry.name }),
        confirmText: t('customers.companyLinkTypes.confirm.deleteConfirm', 'Delete'),
        variant: 'destructive',
      })
      if (!confirmed) return
      const failure = t('customers.companyLinkTypes.errors.deleteFailed', 'Failed to delete the relationship type.')
      try {
        await runMutation({
          operation: async () => {
            const res = await withScopedApiRequestHeaders(buildOptimisticLockHeader(entry.updatedAt), () =>
              apiCall(COMPANY_LINK_TYPES_ENDPOINT, {
                method: 'DELETE',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: entry.id }),
              }),
            )
            if (!res.ok) await raiseCrudError(res.response, failure)
          },
          context: mutationContext,
          mutationPayload: { action: 'delete', id: entry.id },
        })
        flash(t('customers.companyLinkTypes.flash.deleted', 'Relationship type deleted'), 'success')
        await loadTypes()
      } catch (error) {
        reportError(error, failure, 'customers.company_link_type_delete_failed')
        await loadTypes()
      }
    },
    [confirm, loadTypes, mutationContext, reportError, runMutation, t],
  )

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleSubmit()
    }
  }

  const dependencyLabels = React.useMemo<Record<CompanyLinkDependencyType, string>>(
    () => ({
      parent_child: t('customers.companyLinkTypes.dependency.parentChild', 'Parent → child'),
      equal: t('customers.companyLinkTypes.dependency.equal', 'Equal'),
    }),
    [t],
  )

  const visibleTypes = React.useMemo(() => {
    const term = search.trim().toLowerCase()
    const matching = term
      ? types.filter((entry) =>
          [entry.name, entry.parentLabel ?? '', entry.childLabel ?? ''].some((text) => text.toLowerCase().includes(term)),
        )
      : types
    const sort = sorting[0]
    if (!sort) return matching
    const direction = sort.desc ? -1 : 1
    return [...matching].sort(
      (left, right) => direction * compareTypes(left, right, sort.id, dependencyLabels) || left.name.localeCompare(right.name),
    )
  }, [dependencyLabels, search, sorting, types])

  const totalPages = Math.max(1, Math.ceil(visibleTypes.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pageRows = React.useMemo(
    () => visibleTypes.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
    [currentPage, visibleTypes],
  )

  const title = t('customers.companyLinkTypes.title', 'Company relationship types')

  const columns = React.useMemo<ColumnDef<CompanyLinkTypeOption>[]>(
    () => [
      {
        accessorKey: 'name',
        header: t('customers.companyLinkTypes.columns.name', 'Name'),
        meta: { priority: 1, truncate: false },
        cell: ({ row }) => (
          <span className="block max-w-sm whitespace-normal break-words font-medium" data-testid={`company-link-type-row-${row.original.id}`}>
            {row.original.name}
          </span>
        ),
      },
      {
        accessorKey: 'dependencyType',
        header: t('customers.companyLinkTypes.columns.dependency', 'Dependency'),
        meta: { priority: 2 },
        cell: ({ row }) => <span>{dependencyLabels[row.original.dependencyType]}</span>,
      },
      {
        id: 'labels',
        header: t('customers.companyLinkTypes.columns.labels', 'Labels'),
        enableSorting: false,
        meta: { priority: 3, truncate: false },
        cell: ({ row }) =>
          row.original.dependencyType === 'parent_child' ? (
            <span className="block max-w-sm whitespace-normal break-words">
              {row.original.parentLabel} / {row.original.childLabel}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: 'usageCount',
        header: t('customers.companyLinkTypes.columns.usage', 'In use'),
        meta: { priority: 4 },
        cell: ({ row }) => <span>{row.original.usageCount}</span>,
      },
    ],
    [dependencyLabels, t],
  )

  const lockedDependency = dialog.mode === 'edit' && dialog.entry.usageCount > 0

  return (
    <section
      ref={sectionRef}
      id={COMPANY_LINK_TYPE_SETTINGS_ANCHOR}
      className="scroll-mt-24 rounded border bg-card text-card-foreground shadow-sm"
      data-testid="company-link-type-settings"
    >
      <div className="space-y-1 border-b px-6 py-4">
        <h2 className="text-lg font-medium">{title}</h2>
        <p className="text-sm text-muted-foreground">
          {t('customers.companyLinkTypes.description', 'Define how companies can relate to each other, for example partners or franchisor and franchisee.')}
        </p>
      </div>
      <div className="px-2 py-4 sm:px-4">
        {loadError ? (
          <ErrorMessage
            label={loadError}
            action={(
              <Button type="button" variant="outline" size="sm" onClick={() => void loadTypes()}>
                {t('customers.companyLinks.retry', 'Retry')}
              </Button>
            )}
          />
        ) : (
          <div
            role="region"
            aria-label={title}
            tabIndex={0}
            className="w-full min-w-0 max-w-full overflow-x-auto focus-visible:outline-none focus-visible:shadow-focus"
          >
            <DataTable<CompanyLinkTypeOption>
              title={title}
              titleHeadingLevel={2}
              actions={(
                <Button size="sm" onClick={openCreate}>
                  {t('customers.companyLinkTypes.actions.create', 'Add relationship type')}
                </Button>
              )}
              columns={columns}
              data={pageRows}
              embedded
              sortable
              manualSorting
              sorting={sorting}
              onSortingChange={setSorting}
              searchValue={search}
              onSearchChange={(next) => {
                setSearch(next)
                setPage(1)
              }}
              searchPlaceholder={t('customers.companyLinkTypes.searchPlaceholder', 'Search relationship types…')}
              isLoading={loading}
              emptyState={(
                <p className="py-10 text-center text-sm text-muted-foreground">
                  {search.trim()
                    ? t('customers.companyLinkTypes.noMatches', 'No relationship types match the search.')
                    : t('customers.companyLinkTypes.empty', 'No relationship types yet.')}
                </p>
              )}
              pagination={{ page: currentPage, pageSize: PAGE_SIZE, total: visibleTypes.length, totalPages, onPageChange: setPage }}
              refreshButton={{
                label: t('customers.companyLinkTypes.actions.refresh', 'Refresh'),
                onRefresh: () => void loadTypes(),
                isRefreshing: loading,
              }}
              onRowClick={openEdit}
              stickyActionsColumn
              rowActions={(entry) => (
                <RowActions
                  items={[
                    { id: 'edit', label: t('customers.companyLinkTypes.actions.edit', 'Edit'), onSelect: () => openEdit(entry) },
                    {
                      id: 'delete',
                      label: t('customers.companyLinkTypes.actions.delete', 'Delete'),
                      destructive: true,
                      onSelect: () => void handleDelete(entry),
                    },
                  ]}
                />
              )}
            />
          </div>
        )}
      </div>

      <Dialog open={dialog.open} onOpenChange={(open) => { if (!open && !submitting) closeDialog() }}>
        <DialogContent onKeyDown={handleKeyDown}>
          <DialogHeader>
            <DialogTitle>
              {dialog.mode === 'edit'
                ? t('customers.companyLinkTypes.dialog.editTitle', 'Edit relationship type')
                : t('customers.companyLinkTypes.dialog.createTitle', 'Add relationship type')}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <FormField
              id="company-link-type-name"
              label={t('customers.companyLinkTypes.form.name', 'Name')}
              error={nameError ?? undefined}
            >
              <Input
                value={form.name}
                maxLength={150}
                autoFocus
                onChange={(event) => {
                  setNameError(null)
                  setForm((prev) => ({ ...prev, name: event.target.value }))
                }}
              />
            </FormField>
            <div className="space-y-2">
              <Label>{t('customers.companyLinkTypes.form.dependencyType', 'Dependency')}</Label>
              <SegmentedControl
                value={form.dependencyType}
                disabled={lockedDependency}
                aria-label={t('customers.companyLinkTypes.form.dependencyType', 'Dependency')}
                onValueChange={(value) => setForm((prev) => ({ ...prev, dependencyType: value === 'parent_child' ? 'parent_child' : 'equal' }))}
              >
                <SegmentedControlItem value="equal">{dependencyLabels.equal}</SegmentedControlItem>
                <SegmentedControlItem value="parent_child">{dependencyLabels.parent_child}</SegmentedControlItem>
              </SegmentedControl>
              {lockedDependency ? (
                <p className="text-xs text-muted-foreground">
                  {t('customers.companyLinkTypes.form.dependencyLocked', 'The dependency cannot change while relationships use this type.')}
                </p>
              ) : null}
            </div>
            {isParentChild ? (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="company-link-type-parent-label">{t('customers.companyLinkTypes.form.parentLabel', 'Parent label')}</Label>
                  <Input
                    id="company-link-type-parent-label"
                    value={form.parentLabel}
                    maxLength={150}
                    placeholder={t('customers.companyLinkTypes.form.parentLabelPlaceholder', 'e.g. Franchisor')}
                    onChange={(event) => setForm((prev) => ({ ...prev, parentLabel: event.target.value }))}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="company-link-type-child-label">{t('customers.companyLinkTypes.form.childLabel', 'Child label')}</Label>
                  <Input
                    id="company-link-type-child-label"
                    value={form.childLabel}
                    maxLength={150}
                    placeholder={t('customers.companyLinkTypes.form.childLabelPlaceholder', 'e.g. Franchisee')}
                    onChange={(event) => setForm((prev) => ({ ...prev, childLabel: event.target.value }))}
                  />
                </div>
              </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeDialog} disabled={submitting}>
              {t('customers.companyLinkTypes.dialog.cancel', 'Cancel')}
            </Button>
            <Button onClick={() => void handleSubmit()} disabled={submitting || !canSubmit}>
              {submitting ? <Spinner className="mr-2 h-4 w-4" /> : null}
              {t('customers.companyLinkTypes.dialog.save', 'Save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {ConfirmDialogElement}
    </section>
  )
}
