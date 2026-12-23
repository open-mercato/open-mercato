"use client"

import * as React from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Button } from '@open-mercato/ui/primitives/button'
import { useDialogKeyHandler } from '@open-mercato/ui/hooks/useDialogKeyHandler'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useEffectiveDetailReadOnly } from './DetailReadOnly'

type Props = {
  open: boolean
  onOpenChange: (next: boolean) => void
  fileName?: string | null
  onConfirm: () => void
  isDeleting?: boolean
  readOnly?: boolean
}

export function AttachmentDeleteDialog({
  open,
  onOpenChange,
  fileName,
  onConfirm,
  isDeleting,
  readOnly: readOnlyProp = false,
}: Props) {
  const effectiveReadOnly = useEffectiveDetailReadOnly(readOnlyProp)
  const t = useT()
  const description = t(
    'attachments.library.confirm.delete',
    'Delete attachment "{{name}}"? This action cannot be undone.',
  ).replace('{{name}}', fileName || t('attachments.library.metadata.title', 'attachment'))

  const handleConfirm = React.useCallback(() => {
    if (effectiveReadOnly || isDeleting) return
    onConfirm()
  }, [effectiveReadOnly, isDeleting, onConfirm])

  const handleKeyDown = useDialogKeyHandler({
    onConfirm: effectiveReadOnly ? undefined : handleConfirm,
    onCancel: () => onOpenChange(false),
    disabled: isDeleting,
  })

  if (effectiveReadOnly) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{t('attachments.library.actions.delete', 'Delete')}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isDeleting}>
            {t('attachments.library.metadata.cancel', 'Cancel')}
          </Button>
          <Button type="button" variant="destructive-solid" onClick={handleConfirm} disabled={isDeleting}>
            {t('attachments.library.actions.delete', 'Delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
