'use client'

import * as React from 'react'
import { Loader2 } from 'lucide-react'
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
import { Label } from '@open-mercato/ui/primitives/label'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import type { PortalMfaReauth } from './portalMfaClient'

type ReauthMode = 'totp' | 'password'

type PortalReauthDialogProps = {
  open: boolean
  description: string
  allowTotp: boolean
  onSubmit: (reauth: PortalMfaReauth) => Promise<string | null>
  onClose: () => void
}

export default function PortalReauthDialog({ open, description, allowTotp, onSubmit, onClose }: PortalReauthDialogProps) {
  const t = useT()
  const [mode, setMode] = React.useState<ReauthMode>(allowTotp ? 'totp' : 'password')
  const [password, setPassword] = React.useState('')
  const [code, setCode] = React.useState('')
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!open) return
    setMode(allowTotp ? 'totp' : 'password')
    setPassword('')
    setCode('')
    setError(null)
    setSubmitting(false)
  }, [allowTotp, open])

  const reauth = React.useMemo<PortalMfaReauth | null>(() => {
    if (mode === 'password') {
      return password.length > 0 ? { currentPassword: password } : null
    }
    const trimmed = code.trim()
    return trimmed.length >= 6 ? { methodType: 'totp', payload: { code: trimmed } } : null
  }, [code, mode, password])

  const submit = React.useCallback(async () => {
    if (!reauth || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const failure = await onSubmit(reauth)
      if (failure) setError(failure)
    } finally {
      setSubmitting(false)
    }
  }, [onSubmit, reauth, submitting])

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen && !submitting) onClose() }}>
      <DialogContent
        className="sm:max-w-md"
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void submit()
          }
        }}
      >
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('security.portal.reauth.title', "Confirm it's you")}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>

          {mode === 'totp' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="portal-mfa-reauth-code">{t('security.portal.reauth.codeLabel', 'Verification code')}</Label>
              <Input
                id="portal-mfa-reauth-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                autoFocus
                className="font-mono"
              />
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="portal-mfa-reauth-password">{t('security.portal.reauth.passwordLabel', 'Current password')}</Label>
              <PasswordInput
                id="portal-mfa-reauth-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                autoFocus
              />
            </div>
          )}

          {allowTotp ? (
            <Button
              type="button"
              variant="link"
              className="h-auto self-start p-0"
              onClick={() => {
                setMode((current) => (current === 'totp' ? 'password' : 'totp'))
                setError(null)
              }}
            >
              {mode === 'totp'
                ? t('security.portal.reauth.usePassword', 'Use my password instead')
                : t('security.portal.reauth.useCode', 'Use a code from my authenticator app instead')}
            </Button>
          ) : null}

          {error ? (
            <Alert status="error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              {t('security.portal.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={!reauth || submitting}>
              {submitting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
              {t('security.portal.reauth.confirm', 'Confirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
