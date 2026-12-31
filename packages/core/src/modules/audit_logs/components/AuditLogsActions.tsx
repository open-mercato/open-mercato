'use client'

import { formatActionLabel, formatResource } from '../lib/display-helpers'
import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/audit_logs/extension-points'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { DataTable, type DataTableExportConfig, type PaginationProps } from '@open-mercato/ui/backend/DataTable'
import type { RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { auditRecordName, auditChangeSummary, auditExecutionState } from '../lib/rowPresentation'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { ActionLogDetailsDialog } from './ActionLogDetailsDialog'
import { Undo2, RotateCcw } from 'lucide-react'
import { getOperationStorageKey, markRedoConsumed, markUndoSuccess, markUndoRefused, useOperationStorageKey, useRefusedUndoTokens } from '@open-mercato/ui/backend/operations/store'
import { useAuditPermissions, canUndoEntry, canRedoEntry } from '@open-mercato/ui/backend/version-history'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('audit_logs').child({ component: 'AuditLogsActions' })

function AuditLogRowActions({ children }: { items: RowActionItem[]; children: React.ReactNode }) {
  return <div className="flex justify-end gap-1" data-actions-cell>{children}</div>
}

/**
 * `raiseCrudError` prefers the server's `error` body over the fallback message and stamps
 * `status` on anything it builds from an HTTP response, so a numeric `status` is what
 * distinguishes a route's refusal from a client-side failure. Without that check an
 * offline or aborted request would put a raw "Failed to fetch" into the operator's
 * banner; those keep the generic fallback instead.
 */
function resolveReplayErrorReason(
  err: unknown,
  forbiddenFallback: string,
  genericFallback?: string,
): string | undefined {
  if (!(err instanceof Error)) return undefined
  const status = (err as Error & { status?: unknown }).status
  if (typeof status !== 'number') return undefined
  const message = err.message?.trim() ?? ''
  const normalizedGenericFallback = genericFallback?.trim() ?? ''
  if (
    status === 403 && (
      !message
      || message.toLowerCase() === 'forbidden'
      || message.startsWith('[internal]')
      || (normalizedGenericFallback.length > 0 && message === normalizedGenericFallback)
      || /^request failed \(403\)$/i.test(message)
    )
  ) {
    return forbiddenFallback
  }
  return message ? message : undefined
}

export type ActionLogItem = {
  id: string
  commandId: string
  actionLabel: string | null
  executionState: string
  actorUserId: string | null
  actorUserName: string | null
  tenantId: string | null
  tenantName: string | null
  organizationId: string | null
  organizationName: string | null
  resourceKind: string | null
  resourceId: string | null
  undoToken: string | null
  strippedAt?: string | null
  createdAt: string
  updatedAt: string
  snapshotBefore?: unknown | null
  snapshotAfter?: unknown | null
  changes?: Record<string, unknown> | null
  context?: Record<string, unknown> | null
}

export function AuditLogsActions({
  items,
  onRefresh,
  isLoading,
  headerExtras,
  onUndoError,
  onRedoError,
  pagination,
  exporter,
}: {
  items: ActionLogItem[] | undefined
  onRefresh: () => Promise<void>
  isLoading?: boolean
  headerExtras?: React.ReactNode
  /** Receives the server's reason when it sent one, so the page can show why the undo was refused. */
  onUndoError?: (reason?: string) => void
  onRedoError?: (reason?: string) => void
  pagination?: PaginationProps
  exporter?: DataTableExportConfig
}) {
  const t = useT()
  const locale = useLocale()
  const operationStorageKey = useOperationStorageKey()
  const refusedUndoTokens = useRefusedUndoTokens()
  const permissions = useAuditPermissions(true)
  const [undoingToken, setUndoingToken] = React.useState<string | null>(null)
  const [redoingId, setRedoingId] = React.useState<string | null>(null)
  const [selected, setSelected] = React.useState<ActionLogItem | null>(null)
  const actionItems = React.useMemo(() => Array.isArray(items) ? items : [], [items])
  const noneLabel = t('audit_logs.common.none')
  const describeAction = React.useCallback((item: ActionLogItem) => ({
    action: formatActionLabel(item, t),
    record: auditRecordName(item) || formatResource(item, noneLabel, t),
  }), [t, noneLabel])
  const latestPerResource = React.useMemo(() => {
    const map = new Map<string, { id: string; ts: number }>()
    let fallback: { id: string; ts: number } | null = null
    for (const item of actionItems) {
      if (!item.undoToken || item.strippedAt || item.executionState !== 'done') continue
      const parsedTs = Date.parse(item.createdAt)
      const ts = Number.isFinite(parsedTs) ? parsedTs : Number.NEGATIVE_INFINITY
      const key = buildResourceKey(item)
      if (key) {
        const existing = map.get(key)
        if (!existing || ts > existing.ts) {
          map.set(key, { id: item.id, ts })
        }
      } else if (!fallback || ts > fallback.ts) {
        fallback = { id: item.id, ts }
      }
    }
    return {
      map: new Map(Array.from(map.entries(), ([k, v]) => [k, v.id])),
      fallback: fallback?.id ?? null,
    }
  }, [actionItems])
  const latestUndoneId = React.useMemo(() => {
    const undone = actionItems.filter((item) => item.executionState === 'undone' && !item.strippedAt)
    if (!undone.length) return null
    const sorted = [...undone].sort((a, b) => {
      const aTs = Date.parse(a.updatedAt)
      const bTs = Date.parse(b.updatedAt)
      return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0)
    })
    return sorted[0]?.id ?? null
  }, [actionItems])

  const isLatestUndoableForItem = React.useCallback((item: ActionLogItem) => {
    const key = buildResourceKey(item)
    if (key) return latestPerResource.map.get(key) === item.id
    return latestPerResource.fallback === item.id
  }, [latestPerResource])

  const canUndoItem = React.useCallback((item: ActionLogItem) => Boolean(
    item.undoToken && !item.strippedAt && item.executionState === 'done'
    && (!item.tenantId || operationStorageKey)
    && !refusedUndoTokens.includes(item.undoToken) && isLatestUndoableForItem(item)
    && canUndoEntry(permissions, item.actorUserId),
  ), [isLatestUndoableForItem, operationStorageKey, permissions, refusedUndoTokens])
  const latestUndoable = React.useMemo(() => {
    let best: ActionLogItem | undefined
    let bestTs = Number.NEGATIVE_INFINITY
    for (const item of actionItems) {
      if (!canUndoItem(item)) continue
      const parsedTs = Date.parse(item.createdAt)
      const ts = Number.isNaN(parsedTs) ? Number.NEGATIVE_INFINITY : parsedTs
      if (!best || ts > bestTs) {
        best = item
        bestTs = ts
      }
    }
    return best
  }, [actionItems, canUndoItem])

  const isRedoCandidate = React.useCallback((item: ActionLogItem) => item.executionState === 'undone' && latestUndoneId === item.id, [latestUndoneId])

  const handleUndo = React.useCallback(async (item: ActionLogItem) => {
    const token = item.undoToken
    if (!token) return
    const operationOwner = getOperationStorageKey()
    if (item.tenantId && !operationOwner) return
    const genericFallback = t('audit_logs.error.undo')
    setUndoingToken(token)
    try {
      await apiCallOrThrow('/api/audit_logs/audit-logs/actions/undo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ undoToken: token }),
      }, { errorMessage: genericFallback })
      markUndoSuccess(token)
      await onRefresh()
      flash(t('audit_logs.actions.undo_success', describeAction(item)), 'success')
    } catch (err) {
      if (err instanceof Error && 'status' in err && err.status === 409
        && 'code' in err && err.code === 'eudr.errors.undoConflict') {
        markUndoRefused(token, operationOwner)
      }
      logger.error('Undo action failed', { err })
      onUndoError?.(
        resolveReplayErrorReason(
          err,
          t('audit_logs.error.undo_forbidden', "You don't have permission to undo this change."),
          genericFallback,
        ),
      )
    } finally {
      setUndoingToken(null)
    }
  }, [onRefresh, onUndoError, t, describeAction])

  const handleRedo = React.useCallback(async (item: ActionLogItem) => {
    const logId = item.id
    if (!logId) return
    const genericFallback = t('audit_logs.error.redo')
    setRedoingId(logId)
    try {
      await apiCallOrThrow('/api/audit_logs/audit-logs/actions/redo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ logId }),
      }, { errorMessage: genericFallback })
      markRedoConsumed(logId)
      await onRefresh()
      flash(t('audit_logs.actions.redo_success', describeAction(item)), 'success')
    } catch (err) {
      logger.error('Redo action failed', { err })
      onRedoError?.(
        resolveReplayErrorReason(
          err,
          t('audit_logs.error.redo_forbidden', "You don't have permission to redo this change."),
          genericFallback,
        ),
      )
    } finally {
      setRedoingId(null)
    }
  }, [onRefresh, onRedoError, t, describeAction])

  const columns = React.useMemo<ColumnDef<ActionLogItem, unknown>[]>(() => [
    {
      accessorKey: 'actionLabel',
      header: t('audit_logs.actions.columns.action'),
      cell: (info) => {
        const item = info.row.original
        const summary = auditChangeSummary(item, t)
        return (
          <div className="max-w-72">
            <div>{formatActionLabel(item, t)}</div>
            <div className="truncate text-xs text-muted-foreground" title={summary}>{summary}</div>
          </div>
        )
      },
    },
    {
      accessorKey: 'resourceKind',
      header: t('audit_logs.actions.columns.resource'),
      cell: (info) => {
        const item = info.row.original
        const name = auditRecordName(item)
        const resource = formatResource(item, noneLabel, t)
        return (
          <div className="max-w-72">
            {name ? <div className="truncate font-medium" title={name}>{name}</div> : null}
            <div className={name ? 'truncate text-xs text-muted-foreground' : 'truncate'} title={resource}>{resource}</div>
          </div>
        )
      },
    },
    {
      accessorKey: 'actorUserId',
      header: t('audit_logs.actions.columns.user'),
      cell: (info) => info.row.original.actorUserName || noneLabel,
      meta: { priority: 3 },
    },
    {
      accessorKey: 'tenantId',
      header: t('audit_logs.actions.columns.tenant'),
      cell: (info) => info.row.original.tenantName || info.row.original.tenantId || noneLabel,
      meta: { priority: 4 },
    },
    {
      accessorKey: 'organizationId',
      header: t('audit_logs.actions.columns.organization'),
      cell: (info) => info.row.original.organizationName || info.row.original.organizationId || noneLabel,
      meta: { priority: 4 },
    },
    {
      accessorKey: 'createdAt',
      header: t('audit_logs.actions.columns.when'),
      cell: (info) => formatDate(info.getValue() as string, locale),
    },
    {
      accessorKey: 'executionState',
      header: t('audit_logs.actions.columns.status'),
      cell: (info) => auditExecutionState(info.row.original.executionState, t),
    },
  ], [t, locale, noneLabel])

  const rowActions = React.useCallback((item: ActionLogItem) => {
    if (item.strippedAt) {
      return (
        <span className="text-xs text-muted-foreground">
          {t('audit_logs.actions.history_stripped', 'Undo history removed')}
        </span>
      )
    }
    const itemCanRedo = canRedoEntry(permissions, item.actorUserId)
    const canUndo = canUndoItem(item)
    const showRedo = itemCanRedo && item.executionState === 'undone'
    const canRedo = showRedo && isRedoCandidate(item)
    if (!canUndo && !showRedo) return null
    const undoDisabled = undoingToken === item.undoToken || Boolean(redoingId)
    const redoDisabled = !canRedo || redoingId === item.id || Boolean(undoingToken)
    const undoLabel = t('audit_logs.actions.undo_record', describeAction(item))
    const redoLabel = t('audit_logs.actions.redo_record', describeAction(item))
    const onUndo = () => { void handleUndo(item) }
    const onRedo = () => { void handleRedo(item) }
    const items: RowActionItem[] = []
    if (canUndo && !undoDisabled) items.push({ id: 'undo', label: undoLabel, onSelect: onUndo })
    if (canRedo && !redoDisabled) items.push({ id: 'redo', label: redoLabel, onSelect: onRedo })
    return (
      <AuditLogRowActions items={items}>
        {canUndo ? (
          <IconButton
            variant="ghost"
            size="lg"
            type="button"
            aria-label={undoLabel}
            title={undoLabel}
            onClick={onUndo}
            disabled={undoDisabled}
          >
            <Undo2 className="size-4" aria-hidden="true" />
          </IconButton>
        ) : null}
        {showRedo ? (
          <IconButton
            variant="ghost"
            size="lg"
            type="button"
            aria-label={redoLabel}
            title={redoLabel}
            onClick={onRedo}
            disabled={redoDisabled}
          >
            <RotateCcw className="size-4" aria-hidden="true" />
          </IconButton>
        ) : null}
      </AuditLogRowActions>
    )
  }, [t, handleUndo, handleRedo, canUndoItem, isRedoCandidate, undoingToken, redoingId, permissions, describeAction])

  const undoButton = latestUndoable ? (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      onClick={() => { void handleUndo(latestUndoable) }}
      disabled={Boolean(undoingToken) || Boolean(redoingId)}
    >
      {undoingToken ? t('audit_logs.actions.undoing') : t('audit_logs.actions.undo')}
    </Button>
  ) : null

  const combinedActions = undoButton || headerExtras
    ? <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{headerExtras}{undoButton}</div>
    : undefined

  const showSelfOnlyHint = !permissions.isLoading && !permissions.canViewTenant && !!permissions.currentUserId

  return (
    <>
      {showSelfOnlyHint ? (
        <Alert status="information" className="mb-4">
          <AlertDescription>
            {t('audit_logs.hint.view_self_only', 'Showing only your own changes. Contact an administrator for broader access.')}
          </AlertDescription>
        </Alert>
      ) : null}
      <DataTable<ActionLogItem>
        title={t('audit_logs.actions.title')}
        titleHeadingLevel={2}
        data={actionItems}
        columns={columns}
        rowActions={rowActions}
        stickyActionsColumn
        actions={combinedActions}
        perspective={{ tableId: extensionPoints.hosts.actionsTable.tableId }}
        isLoading={Boolean(isLoading) || Boolean(undoingToken) || Boolean(redoingId)}
        onRowClick={(item) => setSelected(item)}
        pagination={pagination}
        exporter={exporter}
      />
      {selected ? (
        <ActionLogDetailsDialog
          item={selected}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  )
}

function buildResourceKey(item: { resourceKind?: string | null; resourceId?: string | null }) {
  const kind = typeof item.resourceKind === 'string' ? item.resourceKind.trim() : ''
  const id = typeof item.resourceId === 'string' ? item.resourceId.trim() : ''
  if (!kind && !id) return null
  return `${kind}::${id}`
}

function formatDate(value: string, locale?: string) {
  return formatDisplayDateTime(value, locale) ?? value
}
