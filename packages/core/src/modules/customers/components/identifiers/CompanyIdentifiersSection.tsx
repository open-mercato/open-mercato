'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import type { z } from 'zod'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { buildCountryOptions } from '@open-mercato/shared/lib/location/countries'
import { CrudForm } from '@open-mercato/ui/backend/CrudForm'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { listCompanyIdentifierTypes } from '../../lib/companyIdentifierTypes'
import type { GuardedMutationRunner } from '../detail/hooks/useInteractionMutations'
import { createIdentifierField, emptyIdentifier, readIdentifier, rethrowIdentifierError } from './CompanyIdentifierEditor'
import { useIdentifierPreviews } from './useIdentifierPreviews'
import { canEditRow, identifierPageSchema, type EditableIdentifier, type Identifier } from './identifierRows'

const resource = 'customers/company-identifiers'
const identifierFormHandle = 'crud-form:customers.customer_company_identifier'
const pageSize = 20

type Props = {
  companyId: string
  canManage: boolean
  companyBusy: boolean
  refreshKey: number
  onChange: () => Promise<void>
  runGuardedMutation: GuardedMutationRunner
}

function IdentifierDialog({ companyId, row, close, saved, restoreFocus }: {
  companyId: string
  row: EditableIdentifier | null
  close: () => void
  saved: () => void
  restoreFocus: () => void
}) {
  const t = useT()
  const options = React.useMemo(() => ({
    legacy: row?.type === 'generic_tax' && row.country === null, isPrimary: row?.isPrimary,
  }), [row])
  const [saving, setSaving] = React.useState(false)
  const active = React.useRef(true)
  React.useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  function dismiss() {
    if (saving) return
    active.current = false
    close()
  }
  const { previews, assertCurrent } = useIdentifierPreviews()
  const fields = React.useMemo(() => [{ ...createIdentifierField(companyId, options, previews), disabled: saving }], [companyId, options, previews, saving])
  const initialValues = React.useMemo(() => row ? {
    id: row.id,
    updatedAt: row.updatedAt,
    identifier: { category: row.category, type: row.type, country: row.country ?? '', value: row.rawValue },
  } : { identifier: emptyIdentifier() }, [row])

  async function submit(values: Record<string, unknown>) {
    if (!active.current) {
      const canceled = t('customers.identifiers.errors.canceled')
      throw createCrudFormError(canceled, { identifier: canceled })
    }
    assertCurrent(t)
    const draft = readIdentifier(values.identifier, t, options)
    setSaving(true)
    try {
      const init = { errorMessage: t('customers.identifiers.saveError') }
      if (row) {
        await updateCrud(resource, { id: row.id, ...draft }, init)
        return
      }
      const { result } = await createCrud<{ id: string }>(resource, { companyEntityId: companyId, ...draft }, init)
      return { resourceId: result?.id }
    } catch (error) {
      setSaving(false)
      rethrowIdentifierError(error, 'identifier')
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) dismiss() }}>
      <DialogContent
        onSubmitCapture={previews.onSubmitCapture}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restoreFocus()
        }}
        className="max-h-screen overflow-y-auto sm:max-w-xl"
        onKeyDown={(event) => {
          if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            if (!saving) event.currentTarget.querySelector('form')?.requestSubmit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t(row ? 'customers.identifiers.edit' : 'customers.identifiers.add')}</DialogTitle>
          <DialogDescription>{t(row?.isPrimary ? 'customers.identifiers.editPrimary' : 'customers.identifiers.manual')}</DialogDescription>
        </DialogHeader>
        <CrudForm<Record<string, unknown>>
          embedded
          injectionSpotId={identifierFormHandle}
          replacementHandle={identifierFormHandle}
          resourceKind="customers.company.identifier"
          customFieldsManageMode="hidden"
          fields={fields}
          initialValues={initialValues}
          submitLabel={t('customers.companies.detail.actions.save')}
          onSubmit={submit}
          onSubmitSuccess={() => { if (active.current) saved() }}
          extraActions={(
            <Button type="button" variant="outline" disabled={saving} onClick={dismiss}>
              {t('customers.companies.detail.actions.cancel')}
            </Button>
          )}
        />
      </DialogContent>
    </Dialog>
  )
}

export default function CompanyIdentifiersSection({ companyId, canManage, companyBusy, refreshKey, onChange, runGuardedMutation }: Props) {
  const t = useT()
  const locale = useLocale()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [page, setPage] = React.useState(1)
  const [data, setData] = React.useState<z.infer<typeof identifierPageSchema> | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const section = React.useRef<HTMLDivElement>(null)
  const addButton = React.useRef<HTMLButtonElement>(null)
  const [editor, setEditor] = React.useState<EditableIdentifier | null | undefined>(undefined)
  const [deleting, setDeleting] = React.useState(false)
  const [revision, reload] = React.useReducer((version: number) => version + 1, 0)
  const editable = canManage && !companyBusy && !deleting && !loading

  React.useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setFailed(false)
    const query = new URLSearchParams({ companyEntityId: companyId, page: String(page), pageSize: String(pageSize) })
    void readApiResultOrThrow<unknown>(`/api/${resource}?${query}`, { signal: controller.signal, cache: 'no-store' }).then((result) => {
      if (controller.signal.aborted) return
      const next = identifierPageSchema.parse(result)
      if (next.items.some((row) => row.companyEntityId !== companyId)) throw new Error('[internal] Identifier owner mismatch')
      const lastPage = Math.max(1, Math.ceil(next.total / pageSize))
      if (page > lastPage) setPage(lastPage)
      else {
        setData(next)
        setLoading(false)
      }
    }).catch(() => {
      if (controller.signal.aborted) return
      setData(null)
      setFailed(true)
      setLoading(false)
    })
    return () => controller.abort()
  }, [companyId, page, refreshKey, revision])

  const columns = React.useMemo<DataTableProps<Identifier>['columns']>(() => {
    const countries = new Map(buildCountryOptions({ locale }).map(({ code, label }) => [code, label]))
    const labels = new Map(listCompanyIdentifierTypes().map(({ type, labelKey }) => [type, t(labelKey)]))
    labels.set('generic_tax', t('customers.identifiers.editor.genericTax'))
    const unknown = <span className="text-muted-foreground">{t('customers.widgets.common.unknown')}</span>
    const verifiedTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
    return [
      {
        accessorKey: 'rawValue',
        header: t('customers.identifiers.editor.value'),
        cell: ({ row: { original } }) => (
          <div className="flex flex-wrap items-center gap-2">
            <span data-identifier-id={original.id} className="whitespace-pre-wrap break-all font-medium">{original.rawValue ?? unknown}</span>
            {original.isPrimary && <Badge variant="muted">{t('customers.identifiers.primary')}</Badge>}
          </div>
        ),
      },
      {
        accessorKey: 'type',
        header: t('customers.identifiers.editor.type'),
        cell: ({ row: { original } }) => (
          <div className="whitespace-normal break-words">
            {original.type ? labels.get(original.type) ?? original.type : unknown}
            {original.category && <p className="text-sm text-muted-foreground">{t(`customers.identifiers.editor.${original.category}`)}</p>}
          </div>
        ),
      },
      {
        accessorKey: 'country',
        header: t('customers.identifiers.editor.country'),
        cell: ({ row: { original } }) => original.country === undefined ? unknown
          : original.country === null ? t('customers.identifiers.editor.unspecified') : countries.get(original.country) ?? original.country,
      },
      {
        accessorKey: 'verifiedAt',
        header: t('customers.identifiers.verification'),
        cell: ({ row: { original } }) => original.verifiedAt && original.verificationSource ? (
          <div className="whitespace-normal break-words">
            {original.verificationSource}
            <p className="text-sm text-muted-foreground"><time dateTime={original.verifiedAt}>{verifiedTime.format(new Date(original.verifiedAt))}</time></p>
          </div>
        ) : original.verifiedAt === null && original.verificationSource === null
          ? <span className="text-muted-foreground">{t('customers.identifiers.unverified')}</span> : unknown,
      },
    ]
  }, [locale, t])

  function refresh() {
    reload()
    void onChange()
  }

  async function remove(row: Identifier) {
    if (!editable || !canEditRow(row) || !await confirm({
      title: t('customers.identifiers.confirmDelete'),
      description: t(row.isPrimary ? 'customers.identifiers.deletePrimary' : 'customers.identifiers.deleteDescription'),
      confirmText: t('customers.identifiers.delete'),
      cancelText: t('customers.companies.detail.actions.cancel'),
      variant: 'destructive',
    })) return
    setDeleting(true)
    try {
      await runGuardedMutation(
        async () => {
          await withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt), () =>
            deleteCrud(resource, row.id, { errorMessage: t('customers.identifiers.deleteError') }))
          flash(t('customers.identifiers.deleted'), 'success')
          refresh()
        },
        { operation: 'deleteCompanyIdentifier', id: row.id, companyEntityId: companyId },
      )
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: refresh })) flash(t('customers.identifiers.deleteError'), 'error')
    } finally {
      setDeleting(false)
    }
  }

  if (failed) return (
    <div className="space-y-3">
      <ErrorMessage label={t('customers.identifiers.loadError')} />
      <Button type="button" variant="outline" onClick={reload}>{t('customers.companies.detail.error.retry')}</Button>
    </div>
  )
  if (!data) return <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />

  return (
    <div ref={section} tabIndex={-1} className="min-w-0 space-y-4">
      <SectionHeader title={t('customers.companies.detail.tabs.identifiers')} count={data.total} action={canManage ? (
        <Button ref={addButton} type="button" size="sm" onClick={() => setEditor(null)} disabled={!editable}>
          <Plus className="size-4" aria-hidden />{t('customers.identifiers.add')}
        </Button>
      ) : undefined} />
      {canManage && companyBusy && <p className="text-sm text-muted-foreground">{t('customers.identifiers.unsaved')}</p>}
      {data.total === 0 ? <TabEmptyState title={t('customers.identifiers.empty')} /> : (
        <DataTable
          columns={columns}
          data={data.items}
          extensionTableId="customers.company_identifiers.list"
          disableRowClick={!editable}
          rowClickActionIds={['edit']}
          sortable={false}
          isLoading={loading}
          rowActions={canManage ? (row) => canEditRow(row) && (
            <RowActions items={[
              { id: 'edit', label: t('customers.identifiers.edit'), disabled: !editable, onSelect: () => { if (editable) setEditor(row) } },
              { id: 'delete', label: t('customers.identifiers.delete'), destructive: true, disabled: !editable, onSelect: () => { void remove(row) } },
            ]} />
          ) : undefined}
          pagination={{ page, pageSize, total: data.total, totalPages: Math.ceil(data.total / pageSize), onPageChange: setPage }}
        />
      )}
      {canManage && !companyBusy && editor !== undefined && (
        <IdentifierDialog companyId={companyId} row={editor} close={() => setEditor(undefined)} restoreFocus={() => {
          const cell = editor && section.current?.querySelector(`[data-identifier-id="${editor.id}"]`)
          const opener = cell?.closest('tr')?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
          const button = opener ?? addButton.current
          if (button && !button.disabled) button.focus()
          else section.current?.focus()
        }} saved={() => {
          setEditor(undefined)
          flash(t('customers.identifiers.saved'), 'success')
          refresh()
        }} />
      )}
      {ConfirmDialogElement}
    </div>
  )
}
