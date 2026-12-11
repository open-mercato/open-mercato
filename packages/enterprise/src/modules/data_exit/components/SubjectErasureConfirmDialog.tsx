'use client'

import * as React from 'react'
import { ShieldAlert } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { Input } from '@open-mercato/ui/primitives/input'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { SubjectErasurePreviewResponse } from './types'

export type SubjectErasureConfirmDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  preview: SubjectErasurePreviewResponse
  maskedLabels: string[]
  requiresApproval?: boolean
  isApprovalAction?: boolean
  submitting: boolean
  onConfirm: (confirmationText: string) => Promise<void> | void
}

export function SubjectErasureConfirmDialog({
  open,
  onOpenChange,
  preview,
  maskedLabels,
  requiresApproval = false,
  isApprovalAction = false,
  submitting,
  onConfirm,
}: SubjectErasureConfirmDialogProps) {
  const t = useT()
  const [typedPhrase, setTypedPhrase] = React.useState('')

  React.useEffect(() => {
    if (!open) setTypedPhrase('')
  }, [open])

  const exactMatch = typedPhrase.trim() === preview.confirmationPhrase

  const handleSubmit = React.useCallback(() => {
    if (!exactMatch || submitting) return
    void onConfirm(typedPhrase.trim())
  }, [exactMatch, onConfirm, submitting, typedPhrase])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        handleSubmit()
      }
    },
    [handleSubmit],
  )

  const title = isApprovalAction
    ? t('data_exit.erasure.confirm.approveTitle', 'Approve and execute GDPR erasure')
    : preview.mode === 'hard_delete'
      ? t('data_exit.erasure.confirm.hardDeleteTitle', 'Confirm permanent deletion')
      : t('data_exit.erasure.confirm.anonymizeTitle', 'Confirm irreversible anonymization')

  const confirmLabel = isApprovalAction
    ? t('data_exit.erasure.confirm.approveButton', 'Approve & execute')
    : requiresApproval
      ? t('data_exit.erasure.confirm.requestApprovalButton', 'Submit for approval')
      : preview.mode === 'hard_delete'
        ? t('data_exit.erasure.confirm.hardDeleteButton', 'Permanently delete')
        : t('data_exit.erasure.confirm.anonymizeButton', 'Anonymize now')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onKeyDown={handleKeyDown}
        data-testid="erasure-confirm-dialog"
      >
        <DialogHeader
          leading={
            <div className="flex size-10 items-center justify-center rounded-full border border-status-error-border bg-status-error-bg text-status-error-text">
              <ShieldAlert className="size-5" aria-hidden="true" />
            </div>
          }
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {t(
              'data_exit.erasure.confirm.description',
              'This action is permanent and bound to the verified impact preview below. Type the confirmation phrase exactly to proceed.',
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2 text-sm">
          <dl className="grid grid-cols-2 gap-3 rounded-md border border-border bg-muted/40 p-3">
            <div>
              <dt className="text-xs text-muted-foreground">{t('data_exit.erasure.confirm.mode', 'Mode')}</dt>
              <dd className="font-medium text-foreground">
                {preview.mode === 'hard_delete'
                  ? t('data_exit.erasure.modes.hard_delete', 'Permanent Delete (Art. 17)')
                  : t('data_exit.erasure.modes.anonymize', 'Anonymize (Art. 17)')}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('data_exit.erasure.confirm.policy', 'Policy')}</dt>
              <dd className="font-medium text-foreground">
                {preview.hardDeletePolicy === 'fallback_anonymize'
                  ? t('data_exit.erasure.policies.fallback_anonymize', 'Fallback to anonymize')
                  : t('data_exit.erasure.policies.strict', 'Strict (fail-closed)')}
              </dd>
            </div>
            <div className="col-span-2">
              <dt className="text-xs text-muted-foreground">
                {t('data_exit.erasure.confirm.planHash', 'Plan fingerprint')}
              </dt>
              <dd className="font-mono text-xs text-foreground">{preview.planDigest.slice(0, 24)}</dd>
            </div>
            {maskedLabels.length > 0 ? (
              <div className="col-span-2">
                <dt className="text-xs text-muted-foreground">
                  {t('data_exit.erasure.confirm.subjects', 'Selected subjects (ephemeral)')}
                </dt>
                <dd className="mt-1 flex flex-wrap gap-1.5">
                  {maskedLabels.map((label, idx) => (
                    <span
                      key={`${label}-${idx}`}
                      className="rounded bg-background px-2 py-0.5 text-xs font-medium text-foreground border border-border"
                    >
                      {label}
                    </span>
                  ))}
                </dd>
              </div>
            ) : null}
          </dl>

          <FormField
            label={t('data_exit.erasure.confirm.phraseLabel', 'Type "{phrase}" to confirm', {
              phrase: preview.confirmationPhrase,
            })}
          >
            <Input
              value={typedPhrase}
              onChange={(event) => setTypedPhrase(event.target.value)}
              placeholder={preview.confirmationPhrase}
              autoFocus
              disabled={submitting}
              aria-label={t('data_exit.erasure.confirm.phraseAria', 'Confirmation phrase')}
              data-testid="erasure-confirm-input"
            />
          </FormField>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
            data-testid="erasure-confirm-cancel"
          >
            {t('data_exit.erasure.confirm.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive-solid"
            onClick={handleSubmit}
            disabled={!exactMatch || submitting}
            data-testid="erasure-confirm-submit"
          >
            {submitting ? <Spinner className="mr-2 size-4" /> : null}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
