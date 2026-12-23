'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import type { z } from 'zod'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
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
import type { GuardedMutationRunner } from '../detail/hooks/useInteractionMutations'
import { DealLineAmount } from './DealLineAmount'
import { DealLineDialog } from './DealLineDialog'
import { DealValueModeField } from './DealValueModeField'
import {
  canEditDealLine, dealLinePageSchema, dealLineResource, dealValueSource,
  type DealLine, type DealWithLines, type EditableDealLine,
} from './dealLineRows'
import { useDealLineColumns } from './useDealLineColumns'

const pageSize = 20

type Props = {
  deal: DealWithLines
  canManage: boolean
  dealBusy: boolean
  onDealChanged: () => Promise<void>
  runGuardedMutation: GuardedMutationRunner
}

export default function DealLineItemsSection({ deal, canManage, dealBusy, onDealChanged, runGuardedMutation }: Props) {
  const t = useT()
  const columns = useDealLineColumns()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [page, setPage] = React.useState(1)
  const [data, setData] = React.useState<z.infer<typeof dealLinePageSchema> | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [failed, setFailed] = React.useState(false)
  const section = React.useRef<HTMLDivElement>(null)
  const addButton = React.useRef<HTMLButtonElement>(null)
  const [editor, setEditor] = React.useState<EditableDealLine | null | undefined>(undefined)
  const [busy, setBusy] = React.useState(false)
  const [revision, reload] = React.useReducer((version: number) => version + 1, 0)
  const editable = canManage && !dealBusy && !busy && !loading

  React.useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setFailed(false)
    const query = new URLSearchParams({ dealId: deal.id, page: String(page), pageSize: String(pageSize) })
    void readApiResultOrThrow<unknown>(`/api/${dealLineResource}?${query}`, { signal: controller.signal, cache: 'no-store' }).then((result) => {
      if (controller.signal.aborted) return
      const next = dealLinePageSchema.parse(result)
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
  }, [deal.id, page, revision])

  const dealIsStale = !busy && !dealBusy && data !== null && data.dealUpdatedAt > deal.updatedAt
  React.useEffect(() => {
    if (dealIsStale) void onDealChanged()
  }, [dealIsStale, onDealChanged])

  async function refresh() {
    setBusy(true)
    reload()
    await onDealChanged()
    setBusy(false)
  }

  async function remove(line: DealLine) {
    if (!editable || !canEditDealLine(line) || !await confirm({
      title: t('customers.deals.lineItems.confirmDelete'),
      description: t('customers.deals.lineItems.deleteDescription'),
      confirmText: t('customers.deals.lineItems.delete'),
      cancelText: t('customers.companies.detail.actions.cancel'),
      variant: 'destructive',
    })) return
    const query = new URLSearchParams({ id: line.id, expectedDealUpdatedAt: deal.updatedAt })
    setBusy(true)
    try {
      await runGuardedMutation(
        () => withScopedApiRequestHeaders(buildOptimisticLockHeader(line.updatedAt), () =>
          deleteCrud(`${dealLineResource}?${query}`, { errorMessage: t('customers.deals.lineItems.deleteError') })),
        { operation: 'deleteDealLineItem', id: line.id, dealId: deal.id },
      )
      flash(t('customers.deals.lineItems.deleted'), 'success')
      await refresh()
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => { void refresh() } })) {
        flash(t('customers.deals.lineItems.deleteError'), 'error')
      }
    } finally {
      setBusy(false)
    }
  }

  if (failed) return (
    <div className="space-y-3">
      <ErrorMessage label={t('customers.deals.lineItems.loadError')} />
      <Button type="button" variant="outline" onClick={reload}>{t('customers.companies.detail.error.retry')}</Button>
    </div>
  )
  if (!data) return <LoadingMessage label={t('customers.companies.detail.sectionLoading')} />

  const source = dealValueSource(deal)
  const empty = <span className="text-muted-foreground">{t('customers.deals.lineItems.noAmount')}</span>
  const header = { title: t('customers.deals.detail.tabs.lines'), count: data.total }
  const addAction = canManage ? (
    <Button ref={addButton} type="button" size="sm" onClick={() => setEditor(null)} disabled={!editable}>
      <Plus className="size-4" aria-hidden />{t('customers.deals.lineItems.add')}
    </Button>
  ) : undefined

  return (
    <div ref={section} tabIndex={-1} className="min-w-0 space-y-4">
      {canManage && dealBusy && <p className="text-sm text-muted-foreground">{t('customers.deals.lineItems.unsaved')}</p>}
      <dl className="grid gap-4 rounded-lg border border-border bg-muted/20 p-4 sm:grid-cols-3">
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">{t('customers.deals.lineItems.calculatedTotal')}</dt>
          <dd className="mt-0.5 text-sm">{deal.calculatedValue ? <DealLineAmount {...deal.calculatedValue} /> : empty}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-xs text-muted-foreground">{t('customers.deals.lineItems.netValue')}</dt>
          <dd className="mt-0.5 flex flex-wrap items-center gap-2 text-sm">
            {deal.valueAmount === null ? empty : <DealLineAmount amount={deal.valueAmount} currencyCode={deal.valueCurrency} />}
            {source === 'override' && <Badge variant="warning">{t('customers.deals.lineItems.source.override')}</Badge>}
          </dd>
        </div>
        <DealValueModeField
          deal={deal}
          canManage={canManage}
          disabled={!editable}
          runGuardedMutation={runGuardedMutation}
          onChanged={refresh}
        />
      </dl>
      {data.total === 0 ? (
        <>
          <SectionHeader {...header} action={addAction} />
          <TabEmptyState title={t('customers.deals.lineItems.empty')} />
        </>
      ) : (
        <div className="[&_table]:min-w-0">
          <DataTable
            embedded
            title={<SectionHeader {...header} />}
            actions={addAction}
            showQueryTime={false}
            columns={columns}
            data={data.items}
            extensionTableId="customers.deal_line_items.list"
            disableRowClick={!editable}
            rowClickActionIds={['edit']}
            sortable={false}
            isLoading={loading}
            rowActions={canManage ? (line) => canEditDealLine(line) && (
              <RowActions items={[
                { id: 'edit', label: t('customers.deals.lineItems.edit'), disabled: !editable, onSelect: () => { if (editable) setEditor(line) } },
                { id: 'delete', label: t('customers.deals.lineItems.delete'), destructive: true, disabled: !editable, onSelect: () => { void remove(line) } },
              ]} />
            ) : undefined}
            pagination={{
              page,
              pageSize,
              total: data.total,
              totalPages: Math.ceil(data.total / pageSize),
              totalIsCapped: data.totalIsCapped,
              onPageChange: setPage,
            }}
          />
        </div>
      )}
      {canManage && editor !== undefined && (
        <DealLineDialog
          deal={deal}
          line={editor}
          runGuardedMutation={runGuardedMutation}
          close={(stale) => {
            setEditor(undefined)
            if (stale) void refresh()
          }}
          restoreFocus={() => {
            const cell = editor && section.current?.querySelector(`[data-deal-line-id="${editor.id}"]`)
            const opener = cell?.closest('tr')?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
            const button = opener ?? addButton.current
            if (button && !button.disabled) button.focus()
            else section.current?.focus()
          }}
          saved={() => {
            setEditor(undefined)
            flash(t('customers.deals.lineItems.saved'), 'success')
            void refresh()
          }}
        />
      )}
      {ConfirmDialogElement}
    </div>
  )
}
