'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import type { DataExitSubjectAction } from '../../../../../../../../lib/data-exit-subject-contract'
import { formatIsoDate } from '../../../../../../lib/uiHelpers'

export type PrivacyRequestConfirmDialogProps = {
  open: boolean
  action: DataExitSubjectAction
  subjectLabel: string
  phrase: string
  expiresAt: string
  requiresIndependentApproval: boolean
  submitting: boolean
  error: string | null
  triggerRef?: React.RefObject<HTMLButtonElement | null>
  onCancel: () => void
  onConfirm: (typedPhrase: string) => void
}

export function PrivacyRequestConfirmDialog({
  open,
  action,
  subjectLabel,
  phrase,
  expiresAt,
  requiresIndependentApproval,
  submitting,
  error,
  triggerRef,
  onCancel,
  onConfirm,
}: PrivacyRequestConfirmDialogProps) {
  const t = useT()
  const [typed, setTyped] = React.useState('')
  const [nowMs, setNowMs] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!open) return
    setNowMs(Date.now())
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, expiresAt])

  const expMs = Date.parse(expiresAt)
  const isExpired = Number.isFinite(expMs) && expMs <= nowMs
  const phraseMatches = typed.trim() === phrase.trim() && phrase.trim().length > 0 && !isExpired

  React.useEffect(() => {
    setTyped('')
  }, [open, phrase, expiresAt])

  const actionLabel =
    action === 'export'
      ? t('privacy.detail.actionExport', 'Subject export')
      : action === 'anonymize'
        ? t('privacy.detail.actionAnonymize', 'Subject anonymization')
        : t('privacy.detail.actionHardDelete', 'Permanent erasure')

  const handleClose = React.useCallback(() => {
    setTyped('')
    onCancel()
  }, [onCancel])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) handleClose() }}>
      <DialogContent
        data-testid="privacy-confirm-dialog"
        onCloseAutoFocus={(event) => {
          const trigger = triggerRef?.current
          if (trigger?.isConnected) {
            event.preventDefault()
            trigger.focus()
          }
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && phraseMatches && !submitting) {
            e.preventDefault()
            onConfirm(typed.trim())
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('privacy.confirm.title', 'Final confirmation')}</DialogTitle>
          <DialogDescription>
            {t(
              'privacy.confirm.description',
              'Review the pinned subject and action carefully. Typing the confirmation phrase queues the Data Exit run.',
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <div className="rounded-md border bg-muted/40 p-3 space-y-1">
            <div>
              <span className="text-muted-foreground">{t('privacy.detail.verifiedLabel', 'Verified subject')}:</span>{' '}
              <span className="font-mono font-medium">{subjectLabel}</span>
            </div>
            <div>
              <span className="text-muted-foreground">{t('privacy.detail.selectAction', 'Select action')}:</span>{' '}
              <span className="font-medium">{actionLabel}</span>
            </div>
            <div className="text-xs text-muted-foreground">
              {t('privacy.confirm.expiresLabel', 'Expires')}: {formatIsoDate(expiresAt)}
            </div>
          </div>

          {isExpired ? (
            <Alert variant="destructive" data-testid="privacy-confirm-expired">
              <AlertDescription>
                {t('privacy.confirm.expiredNotice', 'This confirmation has expired. Cancel and review impact again.')}
              </AlertDescription>
            </Alert>
          ) : null}

          {requiresIndependentApproval ? (
            <Alert>
              <AlertDescription>
                {t(
                  'privacy.confirm.independentApprovalNotice',
                  'Independent second-operator approval is required by Data Exit policy before execution starts.',
                )}
              </AlertDescription>
            </Alert>
          ) : null}

          {error ? (
            <Alert variant="destructive" data-testid="privacy-confirm-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <label className="block space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">
              {t('privacy.confirm.phrasePrompt', 'Type the exact phrase to continue')}:{' '}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground" data-testid="privacy-confirm-phrase">
                {phrase}
              </code>
            </span>
            <Input
              autoFocus
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={t('privacy.confirm.inputPlaceholder', 'Enter confirmation phrase')}
              data-testid="privacy-confirm-input"
            />
          </label>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={handleClose} data-testid="privacy-confirm-cancel">
            {t('privacy.actions.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            variant={action === 'export' ? 'default' : 'destructive-solid'}
            disabled={!phraseMatches || submitting}
            onClick={() => onConfirm(typed.trim())}
            data-testid="privacy-confirm-submit"
          >
            {t('privacy.actions.confirmQueue', 'Confirm and queue')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default PrivacyRequestConfirmDialog
