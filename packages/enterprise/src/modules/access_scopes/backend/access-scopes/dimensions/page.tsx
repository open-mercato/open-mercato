"use client"

import * as React from 'react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Plus } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Tag } from '@open-mercato/ui/primitives/tag'
import type { AccessScopeDimensionItem } from '../../../data/validators'
import { DimensionDialog, type DimensionFormValues } from '../../../components/DimensionDialog'
import { DIMENSIONS_API, dimensionLabel, useScopeDimensions } from '../../../components/useScopeDimensions'

const CONTEXT_ID = 'access_scopes.dimensions'
const DIMENSION_IN_USE = 'ACCESS_SCOPE_DIMENSION_IN_USE'

type DimensionMutationContext = { retryLastMutation: () => Promise<boolean> }

type DimensionRow = AccessScopeDimensionItem & { displayLabel: string }

type DialogState = { open: false } | { open: true; dimensionId: string | null }

function readErrorCode(error: unknown): string | null {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : null
  return typeof code === 'string' ? code : null
}

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

export default function AccessScopeDimensionsPage() {
  const t = useT()
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'access_scopes.dimensions.manage')
  const { items, isLoading, loadFailed, load } = useScopeDimensions()
  const { runMutation, retryLastMutation } = useGuardedMutation<DimensionMutationContext>({ contextId: CONTEXT_ID })
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [dialog, setDialog] = React.useState<DialogState>({ open: false })
  const [isSaving, setIsSaving] = React.useState(false)

  const activeDimension = React.useMemo(
    () => (dialog.open && dialog.dimensionId ? items.find((item) => item.id === dialog.dimensionId) ?? null : null),
    [dialog, items],
  )

  const rows = React.useMemo<DimensionRow[]>(
    () => items.map((item) => ({ ...item, displayLabel: dimensionLabel(item, t) })),
    [items, t],
  )

  const mutate = React.useCallback(async (kind: string, operation: () => Promise<unknown>) => {
    await runMutation({
      context: { retryLastMutation },
      mutationPayload: { kind },
      operation,
    })
  }, [retryLastMutation, runMutation])

  const reportFailure = React.useCallback((error: unknown, fallback: string) => {
    if (surfaceRecordConflict(error, t, { onRefresh: () => void load() })) return
    if (readErrorCode(error) === DIMENSION_IN_USE) {
      flash(t('access_scopes.dimensions.errors.inUse', 'This dimension is used by access scope grants. Remove it from those grants first.'), 'error')
      return
    }
    flash(readErrorMessage(error) ?? fallback, 'error')
  }, [load, t])

  const handleSubmit = React.useCallback(async (values: DimensionFormValues) => {
    if (!dialog.open) return
    const existing = activeDimension
    setIsSaving(true)
    try {
      if (existing?.id) {
        await mutate('update', () => withScopedApiRequestHeaders(buildOptimisticLockHeader(existing.updatedAt), () =>
          readApiResultOrThrow(DIMENSIONS_API, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: existing.id,
              label: values.label,
              valueSource: values.valueSource,
              dictionaryId: values.dictionaryId,
              multiValue: values.multiValue,
            }),
          }),
        ))
      } else {
        await mutate('create', () => readApiResultOrThrow(DIMENSIONS_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(values),
        }))
      }
      flash(t('access_scopes.dimensions.saved', 'Dimension saved.'), 'success')
      setDialog({ open: false })
      await load()
    } catch (error) {
      reportFailure(error, t('access_scopes.dimensions.errors.save', 'Could not save the dimension.'))
    } finally {
      setIsSaving(false)
    }
  }, [activeDimension, dialog, load, mutate, reportFailure, t])

  const handleDelete = React.useCallback(async (row: DimensionRow) => {
    if (!row.id) return
    const confirmed = await confirm({
      title: t('access_scopes.dimensions.delete.title', 'Delete dimension?'),
      text: t('access_scopes.dimensions.delete.text', 'Grants can no longer restrict by {dimension}.', { dimension: row.displayLabel }),
      variant: 'destructive',
    })
    if (!confirmed) return
    const id = row.id
    try {
      await mutate('delete', () => withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt), () =>
        readApiResultOrThrow(`${DIMENSIONS_API}?id=${encodeURIComponent(id)}`, { method: 'DELETE' }, { allowNullResult: true }),
      ))
      flash(t('access_scopes.dimensions.deleted', 'Dimension deleted.'), 'success')
      await load()
    } catch (error) {
      reportFailure(error, t('access_scopes.dimensions.errors.delete', 'Could not delete the dimension.'))
    }
  }, [confirm, load, mutate, reportFailure, t])

  const valueSourceLabels: Record<AccessScopeDimensionItem['valueSource'], string> = {
    entity: t('access_scopes.dimensions.valueSource.entity', 'Records'),
    static: t('access_scopes.dimensions.valueSource.static', 'Fixed list'),
    dictionary: t('access_scopes.dimensions.valueSource.dictionary', 'Dictionary'),
    text: t('access_scopes.dimensions.valueSource.text', 'Free text'),
  }

  const columns: ColumnDef<DimensionRow>[] = [
    { accessorKey: 'displayLabel', header: t('access_scopes.dimensions.columns.label', 'Name') },
    { accessorKey: 'code', header: t('access_scopes.dimensions.columns.code', 'Code') },
    {
      accessorKey: 'origin',
      header: t('access_scopes.dimensions.columns.origin', 'Defined by'),
      cell: ({ row }) => (row.original.origin === 'declared'
        ? <Tag variant="neutral">{t('access_scopes.dimensions.origin.declared', 'Module: {module}', { module: row.original.moduleId ?? '' })}</Tag>
        : <Tag variant="info">{t('access_scopes.dimensions.origin.custom', 'Administrator')}</Tag>),
    },
    {
      accessorKey: 'valueSource',
      header: t('access_scopes.dimensions.columns.valueSource', 'Values'),
      cell: ({ row }) => valueSourceLabels[row.original.valueSource],
    },
  ]

  return (
    <Page>
      <PageHeader
        title={t('access_scopes.dimensions.title', 'Dimensions')}
        description={t('access_scopes.dimensions.description', 'Data dimensions that grants can restrict by. Module dimensions are read-only.')}
        actions={canManage ? (
          <Button type="button" onClick={() => setDialog({ open: true, dimensionId: null })}>
            <Plus className="size-4" />
            {t('access_scopes.dimensions.add', 'Add dimension')}
          </Button>
        ) : undefined}
      />
      <PageBody>
        {isLoading ? (
          <LoadingMessage label={t('access_scopes.dimensions.loading', 'Loading dimensions…')} />
        ) : loadFailed ? (
          <ErrorMessage label={t('access_scopes.dimensions.errors.load', 'Could not load the dimensions.')} />
        ) : (
          <DataTable<DimensionRow>
            columns={columns}
            data={rows}
            emptyState={(
              <div data-testid="access-scope-dimensions-empty">
                <EmptyState title={t('access_scopes.dimensions.empty', 'No dimensions yet.')} />
              </div>
            )}
            rowActions={(row) => (canManage && !row.readOnly ? (
              <RowActions
                items={[
                  { id: 'edit', label: t('access_scopes.dimensions.actions.edit', 'Edit'), onSelect: () => setDialog({ open: true, dimensionId: row.id }) },
                  { id: 'delete', label: t('access_scopes.dimensions.actions.delete', 'Delete'), destructive: true, onSelect: () => void handleDelete(row) },
                ]}
              />
            ) : null)}
          />
        )}
        <DimensionDialog
          open={dialog.open}
          dimension={dialog.open ? activeDimension : null}
          isSaving={isSaving}
          onOpenChange={(open) => { if (!open) setDialog({ open: false }) }}
          onSubmit={(values) => void handleSubmit(values)}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
