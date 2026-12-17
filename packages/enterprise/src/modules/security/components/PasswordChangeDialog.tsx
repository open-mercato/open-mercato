'use client'

import * as React from 'react'
import { Lock } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import PasswordChangeForm, { passwordChangeFormId } from './PasswordChangeForm'

type PasswordChangeDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  restoreFocusRef?: React.RefObject<HTMLElement | null>
}

function submitPasswordChangeForm() {
  const form = document.getElementById(passwordChangeFormId)
  if (form instanceof HTMLFormElement) form.requestSubmit()
}

export default function PasswordChangeDialog({ open, onOpenChange, restoreFocusRef }: PasswordChangeDialogProps) {
  const t = useT()
  const [saving, setSaving] = React.useState(false)

  const close = React.useCallback(() => onOpenChange(false), [onOpenChange])

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!saving) onOpenChange(nextOpen) }}>
      <DialogContent
        className="sm:max-w-md"
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          const opener = restoreFocusRef?.current
          if (!opener || !opener.isConnected) return
          event.preventDefault()
          opener.focus()
        }}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            submitPasswordChangeForm()
          }
        }}
      >
        <DialogHeader leading={<Lock className="size-5" />} className="items-center border-b border-input pb-4">
          <DialogTitle>{t('security.profile.password.form.title', 'Change password')}</DialogTitle>
        </DialogHeader>
        <PasswordChangeForm onSuccess={close} onSavingChange={setSaving} />
        <DialogFooter layout="equal" bordered={false}>
          <Button type="button" variant="outline" onClick={close} disabled={saving}>
            {t('ui.actions.cancel', 'Cancel')}
          </Button>
          <Button type="submit" form={passwordChangeFormId} disabled={saving}>
            {saving ? <Spinner size="sm" /> : null}
            {t('security.profile.password.form.submit', 'Update password')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
