'use client'

import * as React from 'react'
import { Plus } from 'lucide-react'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { DataTable, type DataTableProps } from '@open-mercato/ui/backend/DataTable'
import { RowActions } from '@open-mercato/ui/backend/RowActions'
import { ErrorMessage, LoadingMessage, TabEmptyState, type SectionAction } from '@open-mercato/ui/backend/detail'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { CONTACT_POINT_KINDS, CONTACT_POINTS_EXTENSION_TABLE_ID } from '../../lib/contactPoints/constants'
import { ContactPointDialog } from './ContactPointDialog'
import type { ContactPointItem } from './contactPointsApi'
import type { ContactPointParentChange } from './contactPointsFlow'
import { useContactPointsController } from './hooks/useContactPointsController'
import type { GuardedMutationRunner } from './hooks/useInteractionMutations'

type Props = {
  entityId: string
  parentKind: 'person' | 'company'
  canManage: boolean
  parentVersion?: string | null
  runGuardedMutation: GuardedMutationRunner
  onParentVersionChanged: (change: ContactPointParentChange) => void | Promise<void>
  onActionChange?: (action: SectionAction | null) => void
  emptyLabel?: string
  t: TranslateWithFallbackFn
}
const deliveryVariants = { unknown: 'neutral', deliverable: 'success', bounced: 'warning', invalid: 'error' } as const
const prefix = 'customers.contactPoints.'

export function ContactPointsSection({
  entityId, parentKind, canManage, parentVersion, runGuardedMutation, onParentVersionChanged, onActionChange, t, emptyLabel,
}: Props) {
  const {
    page, list, error, notice, dialog, busy, ConfirmDialogElement,
    openDialog, submit, rowAction, retry, changePage, closeDialog, reconcileKind,
  } = useContactPointsController({ entityId, canManage, parentVersion, runGuardedMutation, onParentVersionChanged, t })

  const ready = canManage && !!list && list.page === page && !error
  const add = React.useMemo(() => ({
    label: t(prefix + 'actions.add'), icon: <Plus className="size-4" aria-hidden />, disabled: !ready || busy,
    onClick: () => openDialog(null),
  }), [busy, openDialog, ready, t])
  React.useEffect(() => {
    onActionChange?.(canManage ? add : null)
    return () => onActionChange?.(null)
  }, [add, canManage, onActionChange])

  const columns = React.useMemo<DataTableProps<ContactPointItem>['columns']>(() => [
    { accessorKey: 'kind', header: t(prefix + 'fields.kind'), cell: ({ row }) => t(prefix + 'kinds.' + row.original.kind) },
    { accessorKey: 'type', header: t(prefix + 'fields.type'), cell: ({ row }) => row.original.typeEntry?.label ?? row.original.type },
    { accessorKey: 'value', header: t(prefix + 'fields.value'), meta: { maxWidth: '320px' } },
    { id: 'primary', header: t(prefix + 'fields.isPrimary'), cell: ({ row }) => list?.primaries[row.original.kind]?.id === row.original.id
      ? <StatusBadge variant="info">{t(prefix + 'fields.isPrimary')}</StatusBadge> : null },
    { accessorKey: 'deliveryStatus', header: t(prefix + 'status'), cell: ({ row: { original } }) => <div className="flex flex-wrap gap-1">
      <StatusBadge variant={deliveryVariants[original.deliveryStatus]}>{t(prefix + 'delivery.' + original.deliveryStatus)}</StatusBadge>
      {original.normalizationState === 'legacy_unparsed' && <StatusBadge variant="warning">{t(prefix + 'repair')}</StatusBadge>}
    </div> },
  ], [list?.primaries, t])

  return <div className="space-y-4">
    {error && <ErrorMessage label={error} action={
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={retry}>{t(prefix + 'retry')}</Button>
    } />}
    {notice && !dialog && <Alert status="warning" style="lighter">{notice}</Alert>}
    {!list || list.page !== page ? !error && <LoadingMessage label={t('customers.people.detail.sectionLoading')} /> : <>
      {CONTACT_POINT_KINDS.map((kind) => {
        const primary = list.primaries[kind]
        if (list.reconciliation[kind] !== 'required' || !primary?.pending) return null
        return <div key={kind} className="flex flex-wrap items-center gap-2">
          <strong>{t(prefix + 'kinds.' + kind)} · {primary.value}</strong>
          <span>{t(prefix + 'pendingHint')}</span>
          {canManage && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => reconcileKind(kind)}>{t(prefix + 'manage')}</Button>}
        </div>
      })}
      <DataTable embedded extensionTableId={CONTACT_POINTS_EXTENSION_TABLE_ID} columns={columns} data={list.items}
        injectionContext={{ entityId, parentKind, canManage }} sortable={false}
        actions={!onActionChange && canManage ? <Button type="button" disabled={add.disabled} onClick={add.onClick}>{add.label}</Button> : undefined}
        emptyState={<TabEmptyState title={emptyLabel ?? t(prefix + 'empty')} />}
        pagination={{ page, pageSize: list.pageSize, total: list.total, totalPages: list.totalPages, totalIsCapped: false, onPageChange: changePage }}
        rowActions={canManage ? (row) => <RowActions items={[
          { id: 'edit', label: t(prefix + 'actions.edit'), onSelect: () => rowAction('edit', row) },
          ...(list.primaries[row.kind]?.id === row.id ? [] : [{ id: 'make-primary', label: t(prefix + 'actions.makePrimary'), onSelect: () => rowAction('make-primary', row) }]),
          { id: 'delete', label: t(prefix + 'actions.delete'), destructive: true, onSelect: () => rowAction('delete', row) },
        ]} /> : undefined}
      />
    </>}
    {dialog && canManage && <ContactPointDialog entityId={entityId} row={dialog.row} t={t} onClose={closeDialog} onSubmit={submit} />}
    {ConfirmDialogElement}
  </div>
}
