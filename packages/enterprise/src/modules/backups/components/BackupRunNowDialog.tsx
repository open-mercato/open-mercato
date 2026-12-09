'use client'

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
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
import { Label } from '@open-mercato/ui/primitives/label'
import { formatDuration } from './format'

interface BackupRunNowDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  expectedDurationMs: number | null
  submitting: boolean
  onConfirm: (label?: string) => Promise<void>
}

export function BackupRunNowDialog({
  open,
  onOpenChange,
  expectedDurationMs,
  submitting,
  onConfirm,
}: BackupRunNowDialogProps) {
  const t = useT()
  const locale = useLocale()
  const [label, setLabel] = React.useState('')

  React.useEffect(() => {
    if (!open) {
      setLabel('')
    }
  }, [open])

  const submit = React.useCallback(async () => {
    if (submitting) return
    const trimmed = label.trim()
    await onConfirm(trimmed.length > 0 ? trimmed : undefined)
  }, [label, onConfirm, submitting])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void submit()
      }
    },
    [submit],
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown} data-testid="backups-run-now-dialog">
        <DialogHeader>
          <DialogTitle>{t('backups.ui.runNowDialog.title', 'Start encrypted backup now?')}</DialogTitle>
          <DialogDescription>
            {expectedDurationMs !== null
              ? t(
                  'backups.ui.runNowDialog.descriptionWithDuration',
                  'This queues a whole-database age-encrypted backup on the worker. Last completed backup took {duration}.',
                  { duration: formatDuration(expectedDurationMs, locale) },
                )
              : t(
                  'backups.ui.runNowDialog.description',
                  'This queues a whole-database age-encrypted backup on the worker. Plaintext backups are never created from the admin panel.',
                )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2 py-2">
          <Label htmlFor="backup-run-label">
            {t('backups.ui.runNowDialog.labelField', 'Optional label')}
          </Label>
          <Input
            id="backup-run-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            maxLength={120}
            placeholder={t('backups.ui.runNowDialog.labelPlaceholder', 'e.g. Pre-upgrade snapshot')}
            disabled={submitting}
          />
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            {t('backups.ui.common.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void submit()}
            disabled={submitting}
            data-testid="backups-run-now-confirm"
          >
            {submitting
              ? t('backups.ui.runNowDialog.starting', 'Starting…')
              : t('backups.ui.runNowDialog.confirm', 'Start backup')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
