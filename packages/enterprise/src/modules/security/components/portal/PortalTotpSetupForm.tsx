'use client'

import * as React from 'react'
import Image from 'next/image'
import { Copy, Loader2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import type { PortalTotpSetupData } from './portalMfaClient'

type PortalTotpSetupFormProps = {
  setup: PortalTotpSetupData
  submitting: boolean
  error: string | null
  onConfirm: (code: string) => void
  onCancel?: () => void
  cancelLabel?: string
}

const TOTP_CODE_LENGTH = 6

export default function PortalTotpSetupForm({
  setup,
  submitting,
  error,
  onConfirm,
  onCancel,
  cancelLabel,
}: PortalTotpSetupFormProps) {
  const t = useT()
  const [code, setCode] = React.useState('')
  const [copied, setCopied] = React.useState(false)
  const trimmedCode = code.trim()
  const canSubmit = trimmedCode.length >= TOTP_CODE_LENGTH && !submitting

  const copySecret = React.useCallback(async () => {
    if (!setup.secret) return
    try {
      await navigator.clipboard.writeText(setup.secret)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }, [setup.secret])

  const handleSubmit = React.useCallback((event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit) return
    onConfirm(trimmedCode)
  }, [canSubmit, onConfirm, trimmedCode])

  const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      if (canSubmit) onConfirm(trimmedCode)
    }
  }, [canSubmit, onConfirm, trimmedCode])

  return (
    <form className="flex flex-col gap-5" onSubmit={handleSubmit} onKeyDown={handleKeyDown} data-testid="portal-mfa-totp-setup">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        {setup.qrDataUrl ? (
          <Image
            src={setup.qrDataUrl}
            alt={t('security.portal.totp.qrAlt', 'QR code for your authenticator app')}
            width={176}
            height={176}
            unoptimized
            className="size-44 shrink-0 rounded-md border border-border bg-background p-2"
          />
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            {t('security.portal.totp.scanInstructions', 'Scan this QR code with your authenticator app, or enter the key manually.')}
          </p>
          {setup.secret ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="portal-mfa-totp-secret">{t('security.portal.totp.manualKey', 'Manual key')}</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="portal-mfa-totp-secret"
                  data-testid="portal-mfa-totp-secret"
                  value={setup.secret}
                  readOnly
                  className="font-mono"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <IconButton
                  type="button"
                  variant="outline"
                  aria-label={t('security.portal.totp.copyKey', 'Copy key')}
                  title={copied ? t('security.portal.totp.copied', 'Copied') : t('security.portal.totp.copyKey', 'Copy key')}
                  onClick={() => { void copySecret() }}
                >
                  <Copy aria-hidden="true" />
                </IconButton>
              </div>
            </div>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="portal-mfa-totp-code">{t('security.portal.totp.codeLabel', '6-digit code')}</Label>
            <Input
              id="portal-mfa-totp-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder={t('security.portal.totp.codePlaceholder', '123456')}
              maxLength={TOTP_CODE_LENGTH}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              className="max-w-xs font-mono"
            />
          </div>
        </div>
      </div>

      {error ? (
        <Alert status="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="outline" onClick={onCancel} disabled={submitting}>
            {cancelLabel ?? t('security.portal.actions.cancel', 'Cancel')}
          </Button>
        ) : null}
        <Button type="submit" disabled={!canSubmit}>
          {submitting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
          {t('security.portal.totp.confirm', 'Confirm')}
        </Button>
      </div>
    </form>
  )
}
