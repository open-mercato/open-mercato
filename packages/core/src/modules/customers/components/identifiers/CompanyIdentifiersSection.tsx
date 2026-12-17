'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import type { z } from 'zod'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { buildCountryOptions } from '@open-mercato/shared/lib/location/countries'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { ErrorMessage, LoadingMessage, TabEmptyState } from '@open-mercato/ui/backend/detail'
import { readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { listCompanyIdentifierTypes } from '../../lib/companyIdentifierTypes'
import type { GuardedMutationRunner } from '../detail/hooks/useInteractionMutations'
import { canEditRow, identifierResource, identifierPageSchema, type EditableIdentifier, type Identifier } from './identifierRows'

const IdentifierDialog = React.lazy(async () => ({
  default: (await import('./CompanyIdentifierDialog')).IdentifierDialog,
}))
const pageSize = 20

type Props = {
  companyId: string
  canManage: boolean
  companyBusy: boolean
  refreshKey: number
  onChange: () => Promise<void>
  runGuardedMutation: GuardedMutationRunner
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
    void readApiResultOrThrow<unknown>(`/api/${identifierResource}?${query}`, { signal: controller.signal, cache: 'no-store' }).then((result) => {
      if (controller.signal.aborted) return
      const next = identifierPageSchema.parse(result)
      if (next.items.some((row) => row.companyEntityId !== companyId)) throw new Error('[internal] Identifier owner mismatch')
      const lastPage = Math.max(1, Math.ceil(next.total / pageSize))
      if (!next.totalIsCapped && page > lastPage) setPage(lastPage)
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
            deleteCrud(identifierResource, row.id, { errorMessage: t('customers.identifiers.deleteError') }))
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

  const header = {
    title: t('customers.companies.detail.tabs.identifiers'),
    count: data.totalIsCapped ? undefined : data.total,
  }
  const addAction = canManage ? (
    <Button ref={addButton} type="button" size="sm" onClick={() => setEditor(null)} disabled={!editable}>
      <Plus className="size-4" aria-hidden />{t('customers.identifiers.add')}
    </Button>
  ) : undefined

  return (
    <div ref={section} tabIndex={-1} className="min-w-0 space-y-4">
      {canManage && companyBusy && <p className="text-sm text-muted-foreground">{t('customers.identifiers.unsaved')}</p>}
      {data.total === 0 ? (
        <>
          <SectionHeader {...header} action={addAction} />
          <TabEmptyState title={t('customers.identifiers.empty')} />
        </>
      ) : (
        <DataTable
          title={<SectionHeader {...header} />}
          actions={(
            <>
              {addAction}
              <span className="text-xs text-muted-foreground sm:hidden">{t('customers.identifiers.scrollColumns')}</span>
            </>
          )}
          showQueryTime={false}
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
          pagination={{ page, pageSize, total: data.total, totalIsCapped: data.totalIsCapped, totalPages: Math.ceil(data.total / pageSize), onPageChange: setPage }}
        />
      )}
      {canManage && !companyBusy && editor !== undefined && (
        <React.Suspense fallback={<LoadingMessage label={t('customers.companies.detail.sectionLoading')} />}>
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
        </React.Suspense>
      )}
      {ConfirmDialogElement}
    </div>
  )
}
