'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage, TabEmptyState, type SectionAction } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { createCrudFormError, normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { CONTACT_POINT_KINDS, CONTACT_POINTS_EXTENSION_TABLE_ID } from '../../lib/contactPoints/constants'
import { ContactPointDialog } from './ContactPointDialog'
import {
  createContactPoint, deleteContactPoint, listContactPoints, reconcileContactPoints, runContactPointMutation, updateContactPoint,
  type ContactPointItem, type ContactPointKind, type ContactPointList, type ContactPointValues,
} from './contactPointsApi'
import { classifyContactPointError, effectivePrimaryKey, type ContactPointParentChange } from './contactPointsFlow'
import type { GuardedMutationRunner } from './hooks/useInteractionMutations'

type Props = {
  entityId: string
  parentKind: 'person' | 'company'
  canManage: boolean
  runGuardedMutation: GuardedMutationRunner
  onParentVersionChanged: (change: ContactPointParentChange) => void | Promise<void>
  onActionChange?: (action: SectionAction | null) => void
  emptyLabel?: string
  t: TranslateWithFallbackFn
}
type RowAction = 'edit' | 'make-primary' | 'delete'
const deliveryVariants = { unknown: 'neutral', deliverable: 'success', bounced: 'warning', invalid: 'error' } as const
const prefix = 'customers.contactPoints.'
class ContactPointReview extends Error {
  constructor(message: string, readonly kind: ContactPointKind, readonly primaryKey: string | null) { super(message) }
}

export function ContactPointsSection({
  entityId, parentKind, canManage, runGuardedMutation, onParentVersionChanged, onActionChange, t, emptyLabel,
}: Props) {
  const [page, setPage] = React.useState(1)
  const [list, setList] = React.useState<ContactPointList | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [dialog, setDialog] = React.useState<{ row: ContactPointItem | null; target?: ContactPointItem } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  const running = React.useRef(false)
  const latest = React.useRef<ContactPointList | null>(null)
  const stale = React.useRef(false)
  const scope = React.useRef<AbortController | null>(null)
  const seen = React.useRef<Record<ContactPointKind, string | null>>({ email: null, phone: null })
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const load = React.useCallback(async (signal: AbortSignal, id?: string) => {
    signal.throwIfAborted()
    const next = await listContactPoints({ entityId, page: id ? 1 : page, id, signal })
    signal.throwIfAborted()
    if (id && latest.current) {
      latest.current = { ...latest.current, entityUpdatedAt: next.entityUpdatedAt, primaries: next.primaries, reconciliation: next.reconciliation }
    } else {
      latest.current = next
    }
    stale.current = false
    setList(latest.current)
    setError(null)
    return next
  }, [entityId, page])

  React.useEffect(() => {
    if (!busy && list?.page === page && page > Math.max(1, list.totalPages)) setPage(Math.max(1, list.totalPages))
  }, [busy, list, page])

  const readFailure = React.useCallback((failure: unknown) => {
    const { type } = classifyContactPointError(failure)
    const message = t(prefix + (type === 'unreadable' ? 'errors.unreadable' : type === 'unavailable' ? 'unavailable' : 'loadError'))
    setError(message)
    return message
  }, [t])

  React.useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    void load(controller.signal).catch((failure) => { if (!controller.signal.aborted) readFailure(failure) })
    return () => controller.abort()
  }, [load, readFailure, canManage, attempt])

  const openDialog = React.useCallback((row: ContactPointItem | null) => {
    const current = latest.current
    if (!current || !canManage) return
    for (const kind of CONTACT_POINT_KINDS) seen.current[kind] = effectivePrimaryKey(kind, current.primaries[kind])
    setNotice(null)
    setDialog({ row })
  }, [canManage])
  const ready = canManage && !!list && list.page === page && !error
  const add = React.useMemo(() => ({
    label: t(prefix + 'actions.add'), icon: <Plus className="size-4" aria-hidden />, disabled: !ready || busy,
    onClick: () => openDialog(null),
  }), [busy, openDialog, ready, t])
  React.useEffect(() => {
    onActionChange?.(canManage ? add : null)
    return () => onActionChange?.(null)
  }, [add, canManage, onActionChange])

  const handleError = (failure: unknown, inForm: boolean) => {
    if (failure instanceof ContactPointReview) {
      seen.current[failure.kind] = failure.primaryKey
      if (inForm) throw failure
      return failure.message
    }
    const problem = classifyContactPointError(failure)
    let message = t(prefix + 'saveError')
    switch (problem.type) {
      case 'record-conflict':
        surfaceRecordConflict(failure, t)
        if (inForm) throw failure
        return t('ui.forms.flash.recordModified')
      case 'unreadable': case 'unavailable':
        message = readFailure(failure)
        break
      case 'duplicate': case 'limit': case 'target-mismatch': case 'not-found':
        message = t(prefix + 'errors.' + (problem.type === 'target-mismatch' ? 'targetMismatch' : problem.type === 'not-found' ? 'notFound' : problem.type))
        break
      case 'field-errors':
        if (inForm) throw createCrudFormError(t('ui.forms.errors.highlighted'), problem.fieldErrors)
        message = Object.values(problem.fieldErrors).join(' ')
        break
      case 'reconciliation-required': message = t(prefix + 'errors.reconciliationRequired'); break
      case 'guard': message = normalizeCrudServerError(failure).message ?? message; break
    }
    if (inForm) throw createCrudFormError(message)
    if (problem.type !== 'unreadable' && problem.type !== 'unavailable') flash(message, 'error')
    return message
  }

  async function act(work: (signal: AbortSignal) => Promise<void>, inForm = false) {
    const signal = scope.current?.signal
    if (!canManage || running.current || !signal || signal.aborted) return
    running.current = true
    setBusy(true)
    setNotice(null)
    try { await work(signal) }
    catch (failure) {
      if (!signal.aborted) handleError(failure, inForm)
      else if (inForm) throw failure
    }
    finally { running.current = false; setBusy(false) }
  }

  async function reconcile(kind: ContactPointKind, signal: AbortSignal) {
    return runContactPointMutation(runGuardedMutation, async () => {
      const { previousEntityUpdatedAt, entityUpdatedAt, projection } = await reconcileContactPoints(entityId, [kind])
      stale.current = true
      try { return await load(signal) }
      finally { await onParentVersionChanged({ source: 'reconcile', previousEntityUpdatedAt, entityUpdatedAt, projection }) }
    }, { entityId, kind, operation: 'reconcile' }, signal)
  }

  async function fresh(signal: AbortSignal) {
    if (stale.current) await load(signal)
    return latest.current!
  }

  async function reloadRow(id: string, signal: AbortSignal) {
    return latest.current!.items.find((item) => item.id === id)
      ?? (await load(signal, id)).items.find((item) => item.id === id) ?? null
  }

  async function rowChanged(signal: AbortSignal) {
    setDialog(null)
    setNotice(t(prefix + 'rowChanged'))
    try { await load(signal) }
    catch (failure) { if (!signal.aborted) readFailure(failure) }
  }

  function review(kind: ContactPointKind, current: ContactPointList) {
    const message = t(prefix + 'review', undefined, { primary: current.primaries[kind]?.value ?? t(prefix + 'none') })
    return new ContactPointReview(message, kind, effectivePrimaryKey(kind, current.primaries[kind]))
  }

  async function write(kind: ContactPointKind, operation: (version: string) => ReturnType<typeof updateContactPoint> | ReturnType<typeof deleteContactPoint>,
    signal: AbortSignal, reconciled: boolean, action: string, rowId?: string) {
    const version = latest.current!.entityUpdatedAt
    try {
      await runContactPointMutation(runGuardedMutation, async () => {
        const { entityUpdatedAt, projectionChanged } = await operation(version)
        stale.current = true
        setDialog(null)
        setNotice(null)
        try { await load(signal) }
        catch (failure) { if (!signal.aborted) readFailure(failure) }
        await onParentVersionChanged({ source: 'write', entityUpdatedAt, projectionChanged })
      }, { entityId, rowId, kind, operation: action }, signal)
    } catch (failure) {
      const problem = classifyContactPointError(failure)
      if (problem.type !== 'reconciliation-required') throw failure
      const next = reconciled ? await load(signal) : await reconcile(problem.kind, signal)
      throw review(problem.kind, next)
    }
  }

  async function submit(values: ContactPointValues) {
    const row = dialog?.target ?? dialog?.row ?? null
    if (row && (values.type ?? null) === row.type && values.value === row.value && values.isPrimary === row.isPrimary) {
      setDialog(null)
      setNotice(null)
      return
    }
    await act(async (signal) => {
      const kind = row?.kind ?? values.kind
      try {
        let current = await fresh(signal)
        const required = current.reconciliation[kind] === 'required'
        if (required) current = await reconcile(kind, signal)
        signal.throwIfAborted()
        if (seen.current[kind] !== effectivePrimaryKey(kind, current.primaries[kind])) {
          throw review(kind, current)
        }
        await write(kind, (version) => row ? updateContactPoint(row, version, values) : createContactPoint(entityId, version, values),
          signal, required, row ? 'update' : 'create', row?.id)
      } catch (failure) {
        if (!row || signal.aborted) throw failure
        if (classifyContactPointError(failure).type === 'not-found') return rowChanged(signal)
        if (!(failure instanceof ContactPointReview)) throw failure
        const target = await reloadRow(row.id, signal)
        if (!target || target.value !== row.value || target.type !== row.type) return rowChanged(signal)
        setDialog((open) => open && { ...open, target })
        throw failure
      }
    }, true)
  }

  function rowAction(action: RowAction, original: ContactPointItem) {
    void act(async (signal) => {
      const { kind } = original
      let current = await fresh(signal)
      const key = effectivePrimaryKey(kind, current.primaries[kind])
      const required = current.reconciliation[kind] === 'required'
      if (required) current = await reconcile(kind, signal)
      if (!current.items.some((item) => item.id === original.id)) current = await load(signal, original.id)
      const found = current.items.find((item) => item.id === original.id)
      if (!found || found.value !== original.value || (required && key !== effectivePrimaryKey(kind, current.primaries[kind]))) {
        setNotice(t(prefix + 'rowChanged'))
        return
      }
      let row = found
      signal.throwIfAborted()
      if (action === 'edit') return openDialog(row)
      const label = t(prefix + (action === 'delete' ? 'actions.delete' : 'actions.makePrimary'))
      let reason = ''
      do {
        const primary = current.primaries[kind]
        if (action === 'make-primary' && primary?.id === row.id) return
        const copy = action === 'make-primary' ? 'makePrimary' : primary?.id === row.id ? 'deletePrimary' : 'deleteSecondary'
        const text = t(prefix + 'confirm.' + copy, undefined, { value: row.value, primary: primary?.value ?? t(prefix + 'none') })
        const ok = await confirm({ title: label, confirmText: label, variant: action === 'delete' ? 'destructive' : 'default',
          text: [reason, text].filter(Boolean).join(' ') })
        if (!ok || signal.aborted) return
        try {
          if (effectivePrimaryKey(kind, primary) !== effectivePrimaryKey(kind, latest.current!.primaries[kind])) {
            throw review(kind, latest.current!)
          }
          await write(kind, (version) => action === 'delete' ? deleteContactPoint(row, version) : updateContactPoint(row, version, { isPrimary: true }),
            signal, !reason && required, action, row.id)
          return
        } catch (failure) {
          if (signal.aborted) return
          if (classifyContactPointError(failure).type === 'not-found') return rowChanged(signal)
          if (!(failure instanceof ContactPointReview)) { handleError(failure, false); return }
          reason = failure.message
          if (current !== latest.current) {
            const refreshed = await reloadRow(row.id, signal)
            current = latest.current!
            if (!refreshed || refreshed.value !== row.value) { setNotice(t(prefix + 'rowChanged')); return }
            row = refreshed
          }
        }
      } while (!signal.aborted)
    })
  }

  const columns = React.useMemo<DataTableProps<ContactPointItem>['columns']>(() => [
    { accessorKey: 'kind', header: t(prefix + 'fields.kind'), cell: ({ row }) => t(prefix + 'kinds.' + row.original.kind) },
    { accessorKey: 'type', header: t(prefix + 'fields.type'), cell: ({ row }) => row.original.typeEntry?.label ?? row.original.type },
    { accessorKey: 'value', header: t(prefix + 'fields.value') },
    { id: 'primary', header: t(prefix + 'fields.isPrimary'), cell: ({ row }) => list?.primaries[row.original.kind]?.id === row.original.id
      ? <StatusBadge variant="info">{t(prefix + 'fields.isPrimary')}</StatusBadge> : null },
    { accessorKey: 'deliveryStatus', header: t(prefix + 'status'), cell: ({ row: { original } }) => <div className="flex flex-wrap gap-1">
      <StatusBadge variant={deliveryVariants[original.deliveryStatus]}>{t(prefix + 'delivery.' + original.deliveryStatus)}</StatusBadge>
      {original.normalizationState === 'legacy_unparsed' && <StatusBadge variant="warning">{t(prefix + 'repair')}</StatusBadge>}
    </div> },
  ], [list?.primaries, t])

  return <div className="space-y-4">
    {error && <ErrorMessage label={error} action={
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setAttempt((count) => count + 1)}>{t(prefix + 'retry')}</Button>
    } />}
    {notice && !dialog && <Alert status="warning" style="lighter">{notice}</Alert>}
    {!list || list.page !== page ? !error && <LoadingMessage label={t('customers.people.detail.sectionLoading')} /> : <>
      {CONTACT_POINT_KINDS.map((kind) => {
        const primary = list.primaries[kind]
        if (list.reconciliation[kind] !== 'required' || !primary?.pending) return null
        return <div key={kind} className="flex flex-wrap items-center gap-2">
          <strong>{t(prefix + 'kinds.' + kind)} · {primary.value}</strong>
          <span>{t(prefix + 'pendingHint')}</span>
          {canManage && <Button size="sm" variant="outline" disabled={busy}
            onClick={() => void act(async (signal) => { await reconcile(kind, signal) })}>{t(prefix + 'manage')}</Button>}
        </div>
      })}
      <DataTable embedded extensionTableId={CONTACT_POINTS_EXTENSION_TABLE_ID} columns={columns} data={list.items}
        injectionContext={{ entityId, parentKind, canManage }} sortable={false}
        actions={!onActionChange && canManage ? <Button disabled={add.disabled} onClick={add.onClick}>{add.label}</Button> : undefined}
        emptyState={<TabEmptyState title={emptyLabel ?? t(prefix + 'empty')} />}
        pagination={{ page, pageSize: list.pageSize, total: list.total, totalPages: list.totalPages, onPageChange: (next) => {
          if (!running.current && !dialog) setPage(next)
        } }}
        rowActions={canManage ? (row) => <RowActions items={[
          { id: 'edit', label: t(prefix + 'actions.edit'), onSelect: () => rowAction('edit', row) },
          ...(list.primaries[row.kind]?.id === row.id ? [] : [{ id: 'make-primary', label: t(prefix + 'actions.makePrimary'), onSelect: () => rowAction('make-primary', row) }]),
          { id: 'delete', label: t(prefix + 'actions.delete'), destructive: true, onSelect: () => rowAction('delete', row) },
        ]} /> : undefined}
      />
    </>}
    {dialog && canManage && <ContactPointDialog entityId={entityId} row={dialog.row} t={t} notice={notice}
      onClose={() => { if (!running.current) { setDialog(null); setNotice(null) } }} onSubmit={submit} />}
    {ConfirmDialogElement}
  </div>
}
