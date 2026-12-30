"use client"

import * as React from 'react'
import { ChevronLeft, Clock, Loader2, RotateCcw, Undo2, X } from 'lucide-react'
import { useOptionalLocale, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '../../primitives/button'
import type { VersionHistoryEntry } from './types'
import { VersionHistoryDetail } from './VersionHistoryDetail'
import { formatDate } from '@open-mercato/core/modules/audit_logs/lib/display-helpers'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { markRedoConsumed, markUndoSuccess } from '@open-mercato/ui/backend/operations/store'
import { getVersionHistoryActionLabel, getVersionHistoryStatusLabel } from './labels'
import { useAuditPermissions, canUndoEntry, canRedoEntry } from './useAuditPermissions'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { humanizeResourceKind } from './labels'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ui')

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

export type VersionHistoryPanelProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  entries: VersionHistoryEntry[]
  isLoading: boolean
  error: string | null
  hasMore: boolean
  onLoadMore: () => void
  t: TranslateFn
  /** Explicit override — when provided, skips auto-check and uses this value directly. */
  canUndoRedo?: boolean
  /** When true (default), auto-checks audit_logs features for the current user. Ignored when canUndoRedo is provided. */
  autoCheckAcl?: boolean
}

export function VersionHistoryPanel({
  open,
  onOpenChange,
  entries,
  isLoading,
  error,
  hasMore,
  onLoadMore,
  t,
  canUndoRedo,
  autoCheckAcl = true,
}: VersionHistoryPanelProps) {
  const locale = useOptionalLocale()
  const shouldAutoCheck = canUndoRedo === undefined && autoCheckAcl
  const permissions = useAuditPermissions(shouldAutoCheck && open)

  const visibleEntries = React.useMemo(() => {
    if (canUndoRedo !== undefined || !shouldAutoCheck) return entries
    if (permissions.isLoading) return entries
    if (permissions.canViewTenant) return entries
    if (!permissions.currentUserId) return entries
    return entries.filter((entry) => entry.actorUserId === permissions.currentUserId)
  }, [entries, canUndoRedo, shouldAutoCheck, permissions])

  const [selectedEntry, setSelectedEntry] = React.useState<VersionHistoryEntry | null>(null)
  const [undoingToken, setUndoingToken] = React.useState<string | null>(null)
  const [redoingId, setRedoingId] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const latestUndoableId = React.useMemo(() => {
    const latest = visibleEntries.find((entry) => entry.undoToken && entry.executionState === 'done')
    return latest?.id ?? null
  }, [visibleEntries])
  const latestUndoneId = React.useMemo(() => {
    const undone = visibleEntries.filter((entry) => entry.executionState === 'undone')
    if (!undone.length) return null
    const sorted = [...undone].sort((a, b) => {
      const aTs = Date.parse(a.updatedAt)
      const bTs = Date.parse(b.updatedAt)
      return (Number.isFinite(bTs) ? bTs : 0) - (Number.isFinite(aTs) ? aTs : 0)
    })
    return sorted[0]?.id ?? null
  }, [visibleEntries])

  React.useEffect(() => {
    if (!open) {
      setSelectedEntry(null)
      setActionError(null)
    }
  }, [open])

  React.useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    const opener = document.activeElement
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [open])

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && open) {
        onOpenChange(false)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onOpenChange])

  const handleUndo = React.useCallback(async (token: string | null) => {
    if (!token) return
    const genericFallback = t('audit_logs.error.undo')
    setUndoingToken(token)
    setActionError(null)
    try {
      await apiCallOrThrow('/api/audit_logs/audit-logs/actions/undo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ undoToken: token }),
      }, { errorMessage: genericFallback })
      markUndoSuccess(token)
      if (typeof window !== 'undefined') {
        window.location.reload()
      }
    } catch (err) {
      logger.error('Undo failed', { err })
      setActionError(
        resolveReplayErrorReason(
          err,
          t('audit_logs.error.undo_forbidden', "You don't have permission to undo this change."),
          genericFallback,
        ) ?? genericFallback,
      )
    } finally {
      setUndoingToken(null)
    }
  }, [t])

  const handleRedo = React.useCallback(async (logId: string | null) => {
    if (!logId) return
    const genericFallback = t('audit_logs.error.redo')
    setRedoingId(logId)
    setActionError(null)
    try {
      await apiCallOrThrow('/api/audit_logs/audit-logs/actions/redo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ logId }),
      }, { errorMessage: genericFallback })
      markRedoConsumed(logId)
      if (typeof window !== 'undefined') {
        window.location.reload()
      }
    } catch (err) {
      logger.error('Redo failed', { err })
      setActionError(
        resolveReplayErrorReason(
          err,
          t('audit_logs.error.redo_forbidden', "You don't have permission to redo this change."),
          genericFallback,
        ) ?? genericFallback,
      )
    } finally {
      setRedoingId(null)
    }
  }, [t])

  if (!open) return null

  const isEmpty = visibleEntries.length === 0 && !isLoading && !error
  const isInitialLoading = visibleEntries.length === 0 && isLoading
  const isInitialError = visibleEntries.length === 0 && !!error

  return (
    <>
      <div
        className="fixed inset-0 z-overlay bg-black/20"
        onClick={() => onOpenChange(false)}
        aria-hidden="true"
      />
      <div
        className="fixed right-0 top-0 z-modal h-full w-full max-w-md border-l bg-background shadow-lg"
        role="dialog"
        aria-modal="true"
        aria-label={t('audit_logs.version_history.title')}
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between border-b px-4 py-3">
            <div className="flex items-center gap-2">
              {selectedEntry ? (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setSelectedEntry(null)}
                  aria-label={t('audit_logs.version_history.detail.back')}
                >
                  <ChevronLeft className="h-5 w-5" />
                </Button>
              ) : (
                <Clock className="h-5 w-5" />
              )}
              <h2 className="font-semibold">
                {selectedEntry
                  ? t('audit_logs.version_history.detail.title')
                  : t('audit_logs.version_history.title')}
              </h2>
            </div>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => onOpenChange(false)}
              aria-label={t('audit_logs.version_history.close')}
            >
              <X className="h-5 w-5" />
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto px-4 py-4">
            {selectedEntry ? (
              <VersionHistoryDetail entry={selectedEntry} t={t} />
            ) : (
              <div className="space-y-3">
                {shouldAutoCheck && !permissions.isLoading && !permissions.canViewTenant && permissions.currentUserId ? (
                  <Alert status="information">
                    <AlertDescription>
                      {t('audit_logs.hint.view_self_only', 'Showing only your own changes. Contact an administrator for broader access.')}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {actionError ? (
                  <Alert status="error">
                    <AlertDescription>{actionError}</AlertDescription>
                  </Alert>
                ) : null}

                {isInitialLoading ? (
                  <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                    <Loader2 className="mb-2 h-8 w-8 animate-spin" />
                    <p>{t('audit_logs.version_history.loading')}</p>
                  </div>
                ) : null}

                {isInitialError ? (
                  <div className="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
                    <p>{t('audit_logs.version_history.error')}</p>
                    <Button variant="ghost" size="sm" onClick={onLoadMore}>
                      {t('audit_logs.common.refresh')}
                    </Button>
                  </div>
                ) : null}

                {isEmpty ? (
                  <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
                    <Clock className="mb-2 h-8 w-8 opacity-50" />
                    <p>{t('audit_logs.version_history.empty')}</p>
                  </div>
                ) : null}

                {visibleEntries.length > 0 ? (
                  <div className="divide-y rounded-lg border">
                    {visibleEntries.map((entry) => {
                      const statusLabel = getVersionHistoryStatusLabel(entry.executionState, t)
                      const actionLabel = getVersionHistoryActionLabel(entry, t)
                      const isRelatedEntry = entry.parentResourceKind != null
                      const entryCanUndo = canUndoRedo !== undefined
                        ? canUndoRedo
                        : (shouldAutoCheck ? canUndoEntry(permissions, entry.actorUserId) : true)
                      const entryCanRedo = canUndoRedo !== undefined
                        ? canUndoRedo
                        : (shouldAutoCheck ? canRedoEntry(permissions, entry.actorUserId) : true)
                      const canUndo = entryCanUndo
                        && Boolean(entry.undoToken)
                        && entry.executionState === 'done'
                        && entry.id === latestUndoableId
                      const showRedo = entryCanRedo && entry.executionState === 'undone'
                      const canRedo = showRedo && entry.id === latestUndoneId
                      return (
                        <div
                          key={entry.id}
                          className={`flex items-start justify-between gap-3 py-3 transition-colors hover:bg-muted/50 ${isRelatedEntry ? 'pl-8 pr-4 border-l-2 border-l-muted-foreground/20' : 'px-4'}`}
                        >
                          <Button
                            type="button"
                            variant="ghost"
                            className="h-auto min-w-0 flex-1 flex-col items-start justify-start gap-1 whitespace-normal px-0 py-0 text-left hover:bg-transparent"
                            onClick={() => setSelectedEntry(entry)}
                          >
                            {isRelatedEntry ? (
                              <span className="text-overline uppercase tracking-wider text-muted-foreground font-medium">
                                {humanizeResourceKind(entry.resourceKind, t)}
                              </span>
                            ) : null}
                            <div className="break-words text-sm font-medium">
                              {actionLabel}
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                              <span>{entry.actorUserName || entry.actorUserId || t('audit_logs.common.none')}</span>
                              <span>•</span>
                              <span>{formatDate(entry.createdAt, locale)}</span>
                              <span>•</span>
                              <span>{statusLabel}</span>
                            </div>
                          </Button>
                          <div className="flex items-center gap-1 pt-1">
                            {canUndo ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 gap-1 px-2 text-xs"
                                aria-label={t('audit_logs.actions.undo')}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  void handleUndo(entry.undoToken)
                                }}
                                disabled={undoingToken === entry.undoToken || Boolean(redoingId)}
                              >
                                <Undo2 className="size-4" aria-hidden="true" />
                                <span>{t('audit_logs.actions.undo')}</span>
                              </Button>
                            ) : null}
                            {showRedo ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 gap-1 px-2 text-xs"
                                aria-label={t('audit_logs.actions.redo')}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  void handleRedo(entry.id)
                                }}
                                disabled={!canRedo || redoingId === entry.id || Boolean(undoingToken)}
                              >
                                <RotateCcw className="size-4" aria-hidden="true" />
                                <span>{t('audit_logs.actions.redo')}</span>
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {error && visibleEntries.length > 0 ? (
                  <div className="text-xs text-status-error-text">{error}</div>
                ) : null}

                {hasMore ? (
                  <div className="pt-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={onLoadMore}
                      disabled={isLoading}
                    >
                      {isLoading ? (
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      ) : null}
                      {t('audit_logs.version_history.load_more')}
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
