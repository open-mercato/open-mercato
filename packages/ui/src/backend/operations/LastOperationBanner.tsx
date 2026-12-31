"use client"
import * as React from 'react'
import { Undo2 } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { Button } from '../../primitives/button'
import { apiCall } from '../utils/apiCall'
import { flash } from '../FlashMessages'
import { useLastOperation, markUndoSuccess, markUndoRefused, dismissOperation, getOperationStorageKey, operationStackConstants, type OperationEntry } from './store'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '../BackendChromeProvider'

function normalizeCommandSegment(segment: string): string {
  const parts = segment.split(/([-_]+)/)
  return parts.map((part, index) => {
    if (!/^[-_]+$/.test(part)) return part
    const next = parts[index + 1]
    if (!next || !/^[A-Za-z0-9]/.test(next)) return part
    parts[index + 1] = next.charAt(0).toUpperCase() + next.slice(1)
    return ''
  }).join('')
}

function operationAuditKeys(commandId: string): string[] {
  const trimmed = commandId.trim()
  const parts = trimmed.split('.').filter(Boolean)
  if (parts.length < 2) return [trimmed]
  const [moduleId, ...segments] = parts
  const candidates = [
    `${moduleId}.audit.${segments.join('.')}`,
    `${moduleId}.audit.${segments.map(normalizeCommandSegment).join('.')}`,
  ]
  if (parts.length >= 3 && segments[0] === moduleId) {
    const tail = segments.slice(1)
    candidates.push(
      `${moduleId}.audit.${tail.join('.')}`,
      `${moduleId}.audit.${tail.map(normalizeCommandSegment).join('.')}`,
    )
  }
  return [...candidates, trimmed]
}

function resolveOperationLabel(
  operation: Pick<OperationEntry, 'commandId' | 'actionLabel' | 'bulkUndoTokens' | 'bulkCount'>,
  t: TranslateFn,
): string {
  const trimmedActionLabel = operation.actionLabel?.trim() ?? ''
  const rawLabel = trimmedActionLabel ? operation.actionLabel! : operation.commandId
  const translatedLabel = t(rawLabel, rawLabel)
  if (translatedLabel !== rawLabel) return translatedLabel
  const isCoalescedBulk =
    (Array.isArray(operation.bulkUndoTokens) && operation.bulkUndoTokens.length > 0)
    || (typeof operation.bulkCount === 'number' && operation.bulkCount > 1)
  if (isCoalescedBulk && trimmedActionLabel) return rawLabel
  for (const candidate of operationAuditKeys(operation.commandId)) {
    const translated = t(candidate, candidate)
    if (translated !== candidate && translated.trim() && !/\{\{?[a-zA-Z0-9_]+\}?\}/.test(translated)) return translated
  }
  return rawLabel
}

export function LastOperationBanner() {
  const t = useT()
  const operation = useLastOperation()
  const { payload, isReady } = useBackendChrome()
  const canUndo = isReady && hasFeature(payload?.grantedFeatures, 'audit_logs.undo_self')
  const [pendingToken, setPendingToken] = React.useState<string | null>(null)
  const router = useRouter()

  const undoToken = operation?.undoToken ?? null
  const isPending = undoToken !== null && pendingToken === undoToken

  React.useEffect(() => {
    if (!undoToken || isPending || !canUndo) return
    const timer = setTimeout(() => {
      dismissOperation(undoToken, { includeEarlier: true })
    }, operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [undoToken, isPending, canUndo])

  if (!operation || !canUndo) return null

  const label = resolveOperationLabel(operation, t)

  async function handleUndo() {
    const undoToken = operation?.undoToken
    if (!undoToken || isPending || !canUndo) return
    const tokens = operation.bulkUndoTokens && operation.bulkUndoTokens.length > 0
      ? operation.bulkUndoTokens
      : [undoToken]
    const operationOwner = getOperationStorageKey()
    setPendingToken(undoToken)
    const completed: string[] = []
    try {
      for (const token of tokens.slice().reverse()) {
        const call = await apiCall<Record<string, unknown>>('/api/audit_logs/audit-logs/actions/undo', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ undoToken: token }),
        })
        if (!call.ok) {
          if (call.status === 409 && call.result?.code === 'eudr.errors.undoConflict') {
            markUndoRefused(token, operationOwner)
            if (operationOwner === getOperationStorageKey()) router.refresh()
          }
          const rawMessage =
            (call.result && typeof call.result.error === 'string' && call.result.error.trim()) ||
            ''
          const message = call.status === 403
            && (!rawMessage || rawMessage.toLowerCase() === 'forbidden' || rawMessage.startsWith('[internal]'))
            ? t('audit_logs.error.undo_forbidden', "You don't have permission to undo this change.")
            : rawMessage
          throw new Error(message || t('audit_logs.banner.undo_failed', 'Failed to undo'))
        }
        completed.push(token)
      }
      markUndoSuccess(tokens)
      flash(t('audit_logs.banner.undo_success'), 'success')
      router.refresh()
      if (typeof window !== 'undefined') {
        try {
          const isJSDOM = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
            ? navigator.userAgent.toLowerCase().includes('jsdom')
            : false
          if (!isJSDOM && typeof window.location?.reload === 'function') {
            window.location.reload()
          }
        } catch {
          // noop in non-browser or jsdom environments
        }
      }
    } catch (err) {
      if (completed.length > 0) markUndoSuccess(completed)
      const message = err instanceof Error && err.message ? err.message : t('audit_logs.banner.undo_error')
      flash(message, 'error')
    } finally {
      setPendingToken(null)
    }
  }

  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="mb-4 flex items-center justify-between gap-3 rounded-md border border-status-warning-border bg-status-warning-bg pl-3 pr-2 py-2 text-sm text-status-warning-text shadow-xs sm:pr-3">
      <div className="min-w-0 truncate">
        <span className="font-medium text-status-warning-text">
          {t('audit_logs.banner.last_operation')}
        </span>
        <span className="ml-2 truncate text-status-warning-text">
          {label}
        </span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => { void handleUndo() }}
        disabled={isPending}
        className="border-status-warning-border bg-status-warning-bg text-status-warning-text hover:bg-status-warning-border hover:text-status-warning-text px-2.5 sm:px-3"
      >
        <Undo2 className="mr-1 size-4" aria-hidden="true" />
        {isPending ? t('audit_logs.actions.undoing') : t('audit_logs.banner.undo')}
      </Button>
    </div>
  )
}
