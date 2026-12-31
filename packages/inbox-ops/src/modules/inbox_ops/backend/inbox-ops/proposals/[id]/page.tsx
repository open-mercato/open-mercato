"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { LoadingMessage, ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { resolveDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import {
  ArrowLeft,
  CheckCircle,
  XCircle,
  AlertTriangle,
  CheckCheck,
  Loader2,
  RefreshCw,
  Users,
  Languages,
  Pencil,
  Trash2,
} from 'lucide-react'
import type { ProposalTranslationEntry } from '../../../../data/entities'
import type { ProposalDetail, ActionDetail, DiscrepancyDetail, EmailDetail } from '../../../../components/proposals/types'
import { ActionCard, ConfidenceBadge, useActionTypeLabels, useDiscrepancyDescriptions } from '../../../../components/proposals/ActionCard'
import { CategoryBadge, CATEGORY_CONFIG, ALL_CATEGORIES, useCategoryLabels } from '../../../../components/proposals/CategoryBadge'
import { getActionBlockReason } from '../../../../lib/actionEligibility'
import { useExecutionMessage } from '../../../../components/proposals/useExecutionMessage'
import { ReplyReview } from '../../../../components/proposals/ReplyReview'
import { EditActionDialog } from '../../../../components/proposals/EditActionDialog'
import { EmailAttachmentsList } from '../../../../components/attachments/EmailAttachmentsList'
import { DeleteEmailDialog, useCanDeleteInboxEmail } from '../../../../components/emails/DeleteEmailDialog'

function formatRecipients(recipients?: { name?: string; email: string }[] | null): string {
  if (!Array.isArray(recipients) || recipients.length === 0) return ''
  return recipients
    .map((recipient) => {
      const name = recipient?.name?.trim() || ''
      const email = recipient?.email?.trim() || ''
      if (name && email) return `${name} <${email}>`
      return name || email
    })
    .filter(Boolean)
    .join(', ')
}

function EmailThreadViewer({ email }: { email: EmailDetail | null }) {
  const t = useT()
  const locale = useLocale()
  if (!email) return null

  const messages = email.threadMessages || []
  const fallbackText = email.rawText || email.cleanedText || ''

  return (
    <div className="space-y-3">
      <h3 className="font-semibold text-sm">{t('inbox_ops.email_thread', 'Email Thread')}</h3>
      {messages.length > 0 ? (
        messages.map((msg, index) => {
          const toText = formatRecipients(msg.to)
          const ccText = formatRecipients(msg.cc)
          const subjectText = msg.subject?.trim() || ''
          return (
            <div key={index} className="border rounded-lg p-3 md:p-4 bg-card">
              <div className="flex items-start gap-2 mb-2">
                <div className="flex-1 min-w-0 space-y-1 [overflow-wrap:anywhere]">
                  <div className="text-sm font-medium break-words">
                    {msg.from?.name || msg.from?.email || t('inbox_ops.sender_unknown', 'Unknown')}
                  </div>
                  {msg.from?.name && msg.from?.email && (
                    <div className="text-xs text-muted-foreground break-words">{msg.from.email}</div>
                  )}
                  {toText && (
                    <div className="text-xs text-muted-foreground break-words">
                      <span>{t('inbox_ops.thread.to', 'To')}: </span>
                      <span className="text-foreground/80">{toText}</span>
                    </div>
                  )}
                  {ccText && (
                    <div className="text-xs text-muted-foreground break-words">
                      <span>{t('inbox_ops.thread.cc', 'CC')}: </span>
                      <span className="text-foreground/80">{ccText}</span>
                    </div>
                  )}
                  {subjectText && (
                    <div className="text-xs break-words">
                      <span className="text-muted-foreground">{t('inbox_ops.thread.subject', 'Subject')}: </span>
                      <span className="font-medium text-foreground">{subjectText}</span>
                    </div>
                  )}
                </div>
                <span className="text-xs text-muted-foreground whitespace-nowrap">
                  {msg.date ? new Date(msg.date).toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: resolveDisplayTimeZone() }) : ''}
                </span>
              </div>
              <div className="text-sm whitespace-pre-wrap break-words text-foreground/80">{msg.body}</div>
            </div>
          )
        })
      ) : fallbackText ? (
        <div className="border rounded-lg p-3 md:p-4 bg-card">
          <div className="text-sm whitespace-pre-wrap break-words text-foreground/80">{fallbackText}</div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t('inbox_ops.no_email_content', 'No email content available')}</p>
      )}
    </div>
  )
}

function CategoryEditDropdown({
  currentCategory,
  onSelect,
  disabled,
}: {
  currentCategory: string | null | undefined
  onSelect: (category: string) => void
  disabled: boolean
}) {
  const t = useT()
  const labels = useCategoryLabels()
  const [isOpen, setIsOpen] = React.useState(false)
  const dropdownRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setIsOpen(false)
    }
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside)
      document.addEventListener('keydown', handleEscape)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [isOpen])

  return (
    <div className="relative inline-block" ref={dropdownRef}>
      <div className="flex items-center gap-1">
        <CategoryBadge category={currentCategory} />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0"
          onClick={() => setIsOpen(!isOpen)}
          disabled={disabled}
          title={t('inbox_ops.recategorize', 'Change Category')}
        >
          <Pencil className="h-3 w-3" />
        </Button>
      </div>
      {isOpen && (
        <div className="absolute top-full left-0 mt-1 z-dropdown w-48 rounded-md border bg-popover shadow-md">
          <div className="p-1">
            {ALL_CATEGORIES.map((cat) => {
              const config = CATEGORY_CONFIG[cat]
              const { Icon } = config
              return (
                <Button
                  key={cat}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={`flex items-center gap-2 w-full justify-start rounded-sm px-2 py-1.5 text-sm hover:bg-accent hover:text-accent-foreground ${currentCategory === cat ? 'bg-accent' : ''}`}
                  onClick={() => { onSelect(cat); setIsOpen(false) }}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {labels[cat] || cat}
                </Button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

export default function ProposalDetailPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const proposalId = params?.id

  const [proposal, setProposal] = React.useState<ProposalDetail | null>(null)
  const [actions, setActions] = React.useState<ActionDetail[]>([])
  const [discrepancies, setDiscrepancies] = React.useState<DiscrepancyDetail[]>([])
  const [email, setEmail] = React.useState<EmailDetail | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [isProcessing, setIsProcessing] = React.useState(false)

  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'inbox-ops-proposal-detail',
  })
  const actionTypeLabels = useActionTypeLabels()
  const executionMessage = useExecutionMessage()
  const resolveDiscrepancyDescription = useDiscrepancyDescriptions()
  const [editingAction, setEditingAction] = React.useState<ActionDetail | null>(null)
  const processingRef = React.useRef(false)
  const [sendingReplyId, setSendingReplyId] = React.useState<string | null>(null)
  const [isDeleteEmailOpen, setIsDeleteEmailOpen] = React.useState(false)
  const canDeleteEmail = useCanDeleteInboxEmail()

  const [translation, setTranslation] = React.useState<ProposalTranslationEntry | null>(null)
  const [isTranslating, setIsTranslating] = React.useState(false)
  const [showTranslation, setShowTranslation] = React.useState(false)

  const handleEditAction = React.useCallback((action: ActionDetail) => {
    const source = new URLSearchParams({ fromInboxProposal: action.proposalId, fromInboxAction: action.id })
    if (action.actionType === 'create_order' || action.actionType === 'create_quote') {
      // Sales can only reserve an eligible action. Correct discrepancies on
      // the proposal first so that saving re-runs matching and validation.
      if (action.status !== 'processing' && getActionBlockReason(action, discrepancies)) {
        setEditingAction(action)
        return
      }
      const kind = action.actionType === 'create_order' ? 'order' : 'quote'
      router.push(`/backend/sales/documents/create?kind=${kind}&${source}`)
      return
    }
    if (action.actionType === 'create_product') {
      router.push(`/backend/catalog/products/create?${source}`)
      return
    }
    setEditingAction(action)
  }, [router, discrepancies])

  const handleTranslate = React.useCallback(async () => {
    if (!proposalId) return
    setIsTranslating(true)
    try {
      const result = await runMutation({
        operation: () => apiCall<{ translation: ProposalTranslationEntry; cached: boolean }>(
          `/api/inbox_ops/proposals/${proposalId}/translate`,
          { method: 'POST', body: JSON.stringify({ targetLocale: locale }) },
        ),
        context: {},
      })
      if (result?.ok && result.result?.translation) {
        setTranslation(result.result.translation)
        setShowTranslation(true)
      } else {
        const detail = (result?.result as Record<string, unknown> | null)?.error
        flash(detail ? `${t('inbox_ops.translate.failed', 'Translation failed')}: ${detail}` : t('inbox_ops.translate.failed', 'Translation failed'), 'error')
      }
    } catch {
      flash(t('inbox_ops.translate.failed', 'Translation failed'), 'error')
    } finally {
      setIsTranslating(false)
    }
  }, [proposalId, locale, t, runMutation])

  const handleCategorize = React.useCallback(async (category: string) => {
    if (!proposalId) return
    const result = await runMutation({
      operation: () => apiCall<{ ok: boolean; category: string; previousCategory: string | null }>(
        `/api/inbox_ops/proposals/${proposalId}/categorize`,
        { method: 'POST', body: JSON.stringify({ category }) },
      ),
      context: {},
    })
    if (result?.ok && result.result?.ok) {
      setProposal((prev) => prev ? { ...prev, category: result.result!.category } : prev)
    } else {
      flash(t('inbox_ops.flash.save_failed', 'Failed to save'), 'error')
    }
  }, [proposalId, t, runMutation])

  const loadData = React.useCallback(async () => {
    if (!proposalId) return
    setIsLoading(true)
    setError(null)
    setIsNotFound(false)
    try {
      const result = await apiCall<{
        proposal: ProposalDetail
        actions: ActionDetail[]
        discrepancies: DiscrepancyDetail[]
        email: EmailDetail
      }>(`/api/inbox_ops/proposals/${proposalId}`)
      if (result?.ok && result.result) {
        setProposal(result.result.proposal)
        setActions(result.result.actions || [])
        setDiscrepancies(result.result.discrepancies || [])
        setEmail(result.result.email)
      } else if (result?.status === 404) {
        setIsNotFound(true)
      } else {
        setError(t('inbox_ops.flash.load_failed', 'Failed to load proposal'))
      }
    } catch {
      setError(t('inbox_ops.flash.load_failed', 'Failed to load proposal'))
    }
    setIsLoading(false)
  }, [proposalId, t])

  React.useEffect(() => { loadData() }, [loadData])

  const handleAcceptAction = React.useCallback(async (actionId: string) => {
    if (processingRef.current) return
    processingRef.current = true
    setIsProcessing(true)
    try {
      const result = await runMutation({
        operation: () => withScopedApiRequestHeaders(
          buildOptimisticLockHeader(actions.find((item) => item.id === actionId)?.updatedAt),
          () => apiCall<{ ok: boolean; error?: string; warning?: string }>(
            `/api/inbox_ops/proposals/${proposalId}/actions/${actionId}/accept`,
            { method: 'POST' },
          ),
        ),
        context: {},
      })
      if (result?.ok && result.result?.ok) {
        if (result.result.warning) flash(executionMessage(result.result.warning), 'warning')
        else flash(t('inbox_ops.flash.action_executed', 'Action executed'), 'success')
      } else if (!surfaceRecordConflict({ status: result?.status, body: result?.result }, t)) {
        flash(executionMessage(result?.result?.error), 'error')
      }
    } catch {
      flash(t('inbox_ops.flash.action_execute_failed', 'Failed to execute action'), 'error')
    } finally {
      await loadData()
      processingRef.current = false
      setIsProcessing(false)
    }
  }, [proposalId, actions, loadData, t, runMutation, executionMessage])

  const handleRejectAction = React.useCallback(async (actionId: string) => {
    if (processingRef.current) return
    processingRef.current = true
    setIsProcessing(true)
    try {
      const result = await runMutation({
        operation: () => apiCall<{ ok: boolean }>(
          `/api/inbox_ops/proposals/${proposalId}/actions/${actionId}/reject`,
          { method: 'POST' },
        ),
        context: {},
      })
      if (result?.ok && result.result?.ok) {
        flash(t('inbox_ops.flash.action_rejected', 'Action rejected'), 'success')
        await loadData()
      } else {
        flash(t('inbox_ops.flash.action_reject_failed', 'Failed to reject action'), 'error')
      }
    } catch {
      flash(t('inbox_ops.flash.action_reject_failed', 'Failed to reject action'), 'error')
    } finally {
      processingRef.current = false
      setIsProcessing(false)
    }
  }, [proposalId, loadData, runMutation, t])

  const handleAcceptAll = React.useCallback(async () => {
    const pendingActions = actions.filter((a) => a.status === 'pending')
    const blocked = pendingActions.filter((action) => getActionBlockReason(action, discrepancies)).length
    const confirmText = blocked > 0
      ? t('inbox_ops.action.bulk_review', 'Execute eligible actions? {count} are ready now. {blocked} are blocked and will run only if their issues are resolved.')
        .replace('{count}', String(pendingActions.length - blocked))
        .replace('{blocked}', String(blocked))
      : t('inbox_ops.action.accept_all_confirm', 'Execute {count} pending actions?').replace('{count}', String(pendingActions.length))

    const confirmed = await confirm({
      title: t('inbox_ops.action.accept_all', 'Accept All'),
      text: confirmText,
    })
    if (!confirmed) return

    if (processingRef.current) return
    processingRef.current = true
    setIsProcessing(true)
    try {
      const result = await runMutation({
        operation: () => apiCall<{ ok: boolean; succeeded: number; failed: number; untouched?: number }>(
          `/api/inbox_ops/proposals/${proposalId}/accept-all`,
          { method: 'POST' },
        ),
        context: {},
      })
      const counts = result?.result
      if (typeof counts?.succeeded !== 'number' || typeof counts.failed !== 'number') {
        flash(t('inbox_ops.flash.accept_all_failed', 'Failed to accept all actions'), 'error')
        return
      }
      const untouched = counts.untouched ?? Math.max(0, pendingActions.length - counts.succeeded - counts.failed)
      const msg = t('inbox_ops.flash.bulk_result', '{succeeded} executed, {failed} failed, {untouched} untouched')
        .replace('{succeeded}', String(counts.succeeded))
        .replace('{failed}', String(counts.failed))
        .replace('{untouched}', String(untouched))
      flash(msg, counts.failed || untouched || !counts.ok ? 'warning' : 'success')
    } catch {
      flash(t('inbox_ops.flash.accept_all_failed', 'Failed to accept all actions'), 'error')
    } finally {
      await loadData()
      processingRef.current = false
      setIsProcessing(false)
    }
  }, [proposalId, actions, discrepancies, confirm, t, loadData, runMutation])

  const handleRejectAll = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('inbox_ops.action.reject_all', 'Reject Proposal'),
      text: t('inbox_ops.action.reject_all_confirm', 'Reject all pending actions in this proposal?'),
    })
    if (!confirmed) return

    if (processingRef.current) return
    processingRef.current = true
    setIsProcessing(true)
    try {
      const result = await runMutation({
        operation: () => apiCall<{ ok: boolean }>(
          `/api/inbox_ops/proposals/${proposalId}/reject`,
          { method: 'POST' },
        ),
        context: {},
      })
      if (result?.ok && result.result?.ok) {
        flash(t('inbox_ops.action.proposal_rejected', 'Proposal rejected'), 'success')
        await loadData()
      } else {
        flash(t('inbox_ops.flash.action_reject_failed', 'Failed to reject action'), 'error')
      }
    } catch {
      flash(t('inbox_ops.flash.action_reject_failed', 'Failed to reject action'), 'error')
    } finally {
      processingRef.current = false
      setIsProcessing(false)
    }
  }, [proposalId, confirm, t, loadData, runMutation])

  const handleRetryExtraction = React.useCallback(async () => {
    if (!email) return
    if (processingRef.current) return
    processingRef.current = true
    setIsProcessing(true)
    try {
      const result = await runMutation({
        operation: () => apiCall<{ ok: boolean }>(
          `/api/inbox_ops/emails/${email.id}/reprocess`,
          { method: 'POST' },
        ),
        context: {},
      })
      if (result?.ok && result.result?.ok) {
        flash(t('inbox_ops.flash.reprocessing_started', 'Reprocessing started'), 'success')
        await loadData()
      } else {
        flash(t('inbox_ops.flash.retry_failed', 'Failed to retry extraction'), 'error')
      }
    } catch {
      flash(t('inbox_ops.flash.retry_failed', 'Failed to retry extraction'), 'error')
    } finally {
      processingRef.current = false
      setIsProcessing(false)
    }
  }, [email, loadData, runMutation, t])

  const handleSendReply = React.useCallback(async (actionId: string) => {
    if (processingRef.current) return
    processingRef.current = true
    setSendingReplyId(actionId)
    try {
      const result = await runMutation({
        operation: () => apiCall<{ ok: boolean; error?: string }>(
          `/api/inbox_ops/proposals/${proposalId}/replies/${actionId}/send`,
          { method: 'POST' },
        ),
        context: {},
      })
      if (result?.ok && result.result?.ok) {
        flash(t('inbox_ops.reply.sent_success', 'Reply sent successfully'), 'success')
      } else {
        flash(executionMessage(result?.result?.error, t('inbox_ops.flash.send_reply_failed', 'Failed to send reply')), 'error')
      }
    } catch {
      flash(t('inbox_ops.flash.send_reply_failed', 'Failed to send reply'), 'error')
    } finally {
      await loadData()
      processingRef.current = false
      setSendingReplyId(null)
    }
  }, [proposalId, t, loadData, runMutation, executionMessage])

  if (isLoading) {
    return (
      <Page>
        <PageBody>
          <LoadingMessage label={t('inbox_ops.loading_proposal', 'Loading proposal...')} />
        </PageBody>
      </Page>
    )
  }
  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('inbox_ops.proposal.notFound', 'Proposal not found.')}
            backHref="/backend/inbox-ops"
            backLabel={t('inbox_ops.proposal.backToList', 'Back to inbox')}
          />
        </PageBody>
      </Page>
    )
  }
  if (error) {
    return (
      <Page>
        <PageBody>
          <ErrorMessage label={error} />
        </PageBody>
      </Page>
    )
  }

  const pendingActions = actions.filter((a) => a.status === 'pending')
  const emailIsProcessing = email?.status === 'processing'
  const emailFailed = email?.status === 'failed'

  return (
    <Page>
      {ConfirmDialogElement}
      {editingAction && (
        <EditActionDialog
          action={editingAction}
          actionTypeLabels={actionTypeLabels}
          onClose={() => setEditingAction(null)}
          onSaved={loadData}
        />
      )}
      <DeleteEmailDialog email={isDeleteEmailOpen ? email : null} onClose={() => setIsDeleteEmailOpen(false)} onDeleted={() => router.push('/backend/inbox-ops')} />

      <div className="flex items-center justify-between px-4 py-3 md:px-6 md:py-4 border-b bg-background">
        <div className="flex items-center gap-2 md:gap-3 min-w-0">
          <Link href="/backend/inbox-ops">
            <Button type="button" variant="ghost" size="sm">
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </Link>
          <div className="min-w-0 flex-1">
            <h1 className="text-base md:text-lg font-semibold truncate">{email?.subject || t('inbox_ops.proposal', 'Proposal')}</h1>
            <p className="text-xs text-muted-foreground truncate">
              {email?.forwardedByName || email?.forwardedByAddress} · {formatDisplayDateTime(email?.receivedAt, locale)}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {canDeleteEmail && email && (
            <Button type="button" variant="destructive-outline" size="sm" className="h-11 md:h-9" onClick={() => setIsDeleteEmailOpen(true)} disabled={isProcessing} aria-label={t('inbox_ops.emails.delete.action', 'Delete email')}>
              <Trash2 className="h-4 w-4 md:mr-1" />
              <span className="hidden md:inline">{t('inbox_ops.emails.delete.action', 'Delete email')}</span>
            </Button>
          )}
          {(pendingActions.length > 0 || (!actions.length && proposal?.status === 'pending')) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-11 md:h-9 text-destructive border-destructive/30 hover:bg-destructive/10"
              onClick={handleRejectAll}
              disabled={isProcessing}
            >
              <XCircle className="h-4 w-4 mr-1" />
              <span className="hidden md:inline">{t('inbox_ops.action.reject_all', 'Reject Proposal')}</span>
            </Button>
          )}
          {pendingActions.length > 1 && (
            <Button type="button" size="sm" className="h-11 md:h-9" onClick={handleAcceptAll} disabled={isProcessing}>
              {isProcessing ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : <CheckCheck className="h-4 w-4 mr-1" />}
              <span className="hidden md:inline">{t('inbox_ops.action.accept_all', 'Accept All')}</span>
            </Button>
          )}
        </div>
      </div>

      <PageBody>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 md:gap-6">
          {/* Left panel: Email Thread */}
          <div className="space-y-4">
            <EmailThreadViewer email={email} />
            {email && <EmailAttachmentsList emailId={email.id} asSection knownEmpty={email.attachmentsStatus == null} />}
          </div>

          {/* Right panel: Summary + Actions */}
          <div className="space-y-4">
            {emailIsProcessing ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <Loader2 className="h-8 w-8 animate-spin text-primary mb-3" />
                <p className="text-sm text-muted-foreground">{t('inbox_ops.extraction_loading', 'AI is analyzing this thread...')}</p>
              </div>
            ) : emailFailed ? (
              <div className="border rounded-lg p-4 bg-status-error-bg border-status-error-border">
                <div className="flex items-center gap-2 mb-2">
                  <AlertTriangle className="h-5 w-5 text-status-error-icon" />
                  <span className="text-sm font-medium text-status-error-text">{t('inbox_ops.extraction_failed', 'Extraction failed')}</span>
                </div>
                {email?.processingError && (
                  <p className="text-xs text-status-error-text mb-3">{email.processingError}</p>
                )}
                <Button type="button" size="sm" variant="outline" onClick={handleRetryExtraction} disabled={isProcessing}>
                  <RefreshCw className="h-4 w-4 mr-1" />
                  {t('inbox_ops.action.retry', 'Retry')}
                </Button>
              </div>
            ) : proposal ? (
              <>
                {/* Summary */}
                <div className="border rounded-lg p-3 md:p-4">
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="font-semibold text-sm">{t('inbox_ops.summary', 'Summary')}</h3>
                    {(proposal.workingLanguage || 'en') !== locale && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={showTranslation ? () => setShowTranslation(false) : handleTranslate}
                        disabled={isTranslating}
                      >
                        {isTranslating ? (
                          <Loader2 className="h-3 w-3 animate-spin mr-1" />
                        ) : (
                          <Languages className="h-3 w-3 mr-1" />
                        )}
                        {showTranslation
                          ? t('inbox_ops.translate.show_original', 'Show original')
                          : t('inbox_ops.translate.translate', 'Translate')}
                      </Button>
                    )}
                  </div>
                  <p className="text-sm text-foreground/80 mb-3">
                    {showTranslation && translation ? translation.summary : proposal.summary}
                  </p>

                  <div className="flex items-center gap-4 mb-3 flex-wrap">
                    <div>
                      <span className="text-xs text-muted-foreground">{t('inbox_ops.confidence', 'Confidence')}</span>
                      <ConfidenceBadge value={proposal.confidence} />
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">{t('inbox_ops.category', 'Category')}</span>
                      <CategoryEditDropdown
                        currentCategory={proposal.category}
                        onSelect={handleCategorize}
                        disabled={isProcessing}
                      />
                    </div>
                  </div>

                  {proposal.possiblyIncomplete && (
                    <div className="flex items-center gap-2 text-xs text-status-warning-text bg-status-warning-bg rounded px-2 py-1 mb-3">
                      <AlertTriangle className="h-3 w-3" />
                      {t('inbox_ops.possibly_incomplete', 'This thread appears to be a partial forward')}
                    </div>
                  )}

                  {/* Participants */}
                  {proposal.participants.length > 0 && (
                    <div>
                      <h4 className="text-xs font-medium text-muted-foreground mb-1">{t('inbox_ops.participants', 'Participants')}</h4>
                      <div className="space-y-1">
                        {proposal.participants.map((p, idx) => (
                          <div key={idx} className="flex items-center gap-2 text-sm">
                            <Users className="h-3 w-3 text-muted-foreground" />
                            <span>{p.name}</span>
                            <span className="text-xs text-muted-foreground">({p.role})</span>
                            {p.matchedContactId && <CheckCircle className="h-3 w-3 text-status-success-icon" />}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Discrepancies not tied to a specific action */}
                {(() => {
                  const actionIds = new Set(actions.map((a) => a.id))
                  const general = discrepancies.filter((d) => !d.resolved && (!d.actionId || !actionIds.has(d.actionId)))
                  if (general.length === 0) return null
                  return (
                    <div className="border rounded-lg p-3 md:p-4 bg-status-warning-bg border-status-warning-border">
                      <div className="flex items-center gap-2 mb-2">
                        <AlertTriangle className="h-4 w-4 text-status-warning-icon" />
                        <h3 className="font-semibold text-sm text-status-warning-text">{t('inbox_ops.discrepancies', 'Issues Detected')}</h3>
                      </div>
                      <div className="space-y-1.5">
                        {general.map((d) => (
                          <div key={d.id} className={`flex items-start gap-2 text-xs rounded px-2 py-1.5 ${
                            d.severity === 'error' ? 'bg-status-error-bg text-status-error-text' : 'bg-status-warning-bg text-status-warning-text'
                          }`}>
                            <AlertTriangle className="h-3 w-3 mt-0.5 flex-shrink-0" />
                            <div>
                              <span>{resolveDiscrepancyDescription(d.description, d.foundValue)}</span>
                              {(d.expectedValue || d.foundValue) && (
                                <div className="mt-0.5 text-overline opacity-80">
                                  {d.expectedValue && <span>{t('inbox_ops.discrepancy.expected', 'Expected')}: {d.expectedValue}</span>}
                                  {d.expectedValue && d.foundValue && <span> · </span>}
                                  {d.foundValue && <span>{t('inbox_ops.discrepancy.found', 'Found')}: {d.foundValue}</span>}
                                </div>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )
                })()}

                {/* Actions */}
                <div>
                  <h3 className="font-semibold text-sm mb-2">{t('inbox_ops.actions', 'Proposed Actions')}</h3>
                  {actions.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('inbox_ops.no_actions', 'No actionable items detected in this thread')}</p>
                  ) : (
                    <div className="space-y-3">
                      {actions.map((action) => (
                        <div key={action.id}>
                          <ActionCard
                            busy={isProcessing || sendingReplyId !== null}
                            action={action}
                            discrepancies={discrepancies}
                            actionTypeLabels={actionTypeLabels}
                            onAccept={handleAcceptAction}
                            onReject={handleRejectAction}
                            onRetry={handleAcceptAction}
                            onEdit={handleEditAction}
                            translatedDescription={showTranslation ? translation?.actions[action.id] : undefined}
                            resolveDiscrepancyDescription={resolveDiscrepancyDescription}
                          />
                          {action.actionType === 'draft_reply' && (action.status === 'executed' || action.status === 'accepted') && (
                            <ReplyReview action={action} sending={isProcessing || sendingReplyId !== null} onSend={handleSendReply} />
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      </PageBody>
    </Page>
  )
}
