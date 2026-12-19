'use client'

import * as React from 'react'
import { Loader2 } from 'lucide-react'
import Image from 'next/image'
import { useRouter } from 'next/navigation.js'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'
import { DigitInput } from '@open-mercato/ui/primitives/digit-input'
import { Label } from '@open-mercato/ui/primitives/label'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import type { MfaMethod } from '../types'
import MfaEnabledMethodSection from './MfaEnabledMethodSection'
import { useMfaMutation } from './hooks/useMfaMutation'
import { buildMfaApiPath, useMfaApiBase } from './mfa-api-context'

const totpCodeLength = 6

type TotpSetupResponse = {
  setupId?: string
  clientData?: Record<string, unknown>
  secret?: string
  uri?: string
  qrDataUrl?: string
}

type TotpSetupState = {
  setupId: string
  secret: string | null
  uri: string | null
  qrDataUrl: string | null
}

type TotpConfirmResponse = {
  ok?: boolean
}

type TotpProviderDetailsProps = {
  methods?: MfaMethod[]
  saving?: boolean
  onRemoveMethod?: (method: MfaMethod) => Promise<void> | void
  onMethodsChanged?: () => Promise<void> | void
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeTotpSetupResponse(response: TotpSetupResponse): TotpSetupState {
  const setupId = readNonEmptyString(response.setupId)
  if (!setupId) {
    throw new Error('Missing setupId')
  }

  const clientData = response.clientData && typeof response.clientData === 'object'
    ? response.clientData
    : {}

  return {
    setupId,
    secret: readNonEmptyString(clientData.secret) ?? readNonEmptyString(response.secret),
    uri: readNonEmptyString(clientData.uri) ?? readNonEmptyString(response.uri),
    qrDataUrl: readNonEmptyString(clientData.qrDataUrl) ?? readNonEmptyString(response.qrDataUrl),
  }
}

export default function TotpProviderDetails({
  methods = [],
  saving = false,
  onRemoveMethod,
  onMethodsChanged,
}: TotpProviderDetailsProps) {
  const t = useT()
  const apiBase = useMfaApiBase()
  const mutateMfa = useMfaMutation()
  const router = useRouter()
  const [loading, setLoading] = React.useState(false)
  const [setup, setSetup] = React.useState<TotpSetupState | null>(null)
  const [setupError, setSetupError] = React.useState<string | null>(null)
  const [showManualSecret, setShowManualSecret] = React.useState(false)
  const [code, setCode] = React.useState('')
  const codeInputId = React.useId()
  const hasConfiguredMethod = methods.length > 0

  const startSetup = React.useCallback(async () => {
    if (hasConfiguredMethod) return
    setLoading(true)
    setSetupError(null)
    try {
      const result = await mutateMfa<TotpSetupResponse>(
        buildMfaApiPath(apiBase, 'provider', 'totp'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      )
      setSetup(normalizeTotpSetupResponse(result))
      setShowManualSecret(false)
      setCode('')
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : t('security.profile.mfa.totp.setupError', 'Failed to prepare authenticator setup.')
      setSetupError(message)
    } finally {
      setLoading(false)
    }
  }, [apiBase, hasConfiguredMethod, mutateMfa, t])

  const confirmSetup = React.useCallback(async () => {
    if (!setup || hasConfiguredMethod || code.trim().length === 0) return
    setLoading(true)
    setSetupError(null)
    try {
      await mutateMfa<TotpConfirmResponse>(
        buildMfaApiPath(apiBase, 'provider', 'totp'),
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ setupId: setup.setupId, payload: { code: code.trim() } }),
        },
      )
      setCode('')
      setSetup(null)
      setShowManualSecret(false)
      flash(t('security.profile.mfa.totp.confirmSuccess', 'TOTP method enabled.'), 'success')
      if (onMethodsChanged) {
        try {
          await onMethodsChanged()
        } catch {
          router.push('/backend/profile/security/mfa')
        }
      } else {
        router.push('/backend/profile/security/mfa')
      }
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : t('security.profile.mfa.totp.confirmError', 'Failed to enable authenticator app.')
      setSetupError(message)
    } finally {
      setLoading(false)
    }
  }, [apiBase, code, hasConfiguredMethod, mutateMfa, onMethodsChanged, router, setup, t])

  React.useEffect(() => {
    if (hasConfiguredMethod || setup != null) return
    void startSetup()
  }, [hasConfiguredMethod, setup, startSetup])

  const handleCancel = React.useCallback(() => {
    router.push('/backend/profile/security/mfa')
  }, [router])

  if (hasConfiguredMethod) {
    return (
      <div className="flex flex-col gap-4">
        {methods.map((method) => (
          <MfaEnabledMethodSection
            key={method.id}
            method={method}
            detail={method.label}
            disabled={saving || loading}
            onRemove={onRemoveMethod}
          />
        ))}
      </div>
    )
  }

  const verifyTitle = t('security.profile.mfa.totp.verifyTitle', 'Verify the code from the app')
  const canConfirm = !loading && setup != null && code.trim().length >= totpCodeLength

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (!canConfirm) return
        void confirmSetup()
      }}
    >
      <Section
        title={t('security.profile.mfa.status.notSetUp', 'Not set up')}
        icon="smartphone"
        footer={(
          <>
            <Button type="button" variant="outline" size="sm" className="font-normal" onClick={handleCancel}>
              {t('ui.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" size="sm" className="font-normal" disabled={!canConfirm}>
              {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
              {t('security.profile.mfa.method.enable', 'Turn on')}
            </Button>
          </>
        )}
      >
        <div className="flex flex-col gap-6 pl-6">
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm leading-5 text-foreground">
              {t('security.profile.mfa.totp.scanTitle', 'Scan the QR code')}
            </p>
            {setup?.qrDataUrl ? (
              <Image
                src={setup.qrDataUrl}
                alt={t('security.profile.mfa.totp.qrAlt', 'TOTP QR code')}
                width={176}
                height={176}
                unoptimized
                className="size-44 rounded-md bg-white p-2"
              />
            ) : loading ? (
              <div role="status" aria-label={t('security.profile.mfa.totp.loadingQr', 'Preparing QR code...')}>
                <Skeleton className="size-44" />
              </div>
            ) : (
              <p className="text-sm leading-5 text-muted-foreground">
                {t('security.profile.mfa.totp.loadingQrFallback', 'QR code unavailable')}
              </p>
            )}
            {setup?.secret ? (
              <LinkButton
                variant="black"
                underline="always"
                className="font-normal"
                aria-expanded={showManualSecret}
                onClick={() => setShowManualSecret((prev) => !prev)}
              >
                {showManualSecret
                  ? t('security.profile.mfa.totp.hideManual', 'Hide setup key')
                  : t('security.profile.mfa.totp.showManual', 'Show setup key')}
              </LinkButton>
            ) : null}
            {showManualSecret && setup?.secret ? (
              <code className="break-all rounded-md bg-muted px-3 py-2 font-mono text-sm leading-5 text-foreground">
                {setup.secret}
              </code>
            ) : null}
          </div>
          <div className="flex flex-col items-start gap-3">
            <Label htmlFor={codeInputId} className="text-sm font-normal leading-5 text-foreground">
              {verifyTitle}
            </Label>
            <DigitInput
              id={codeInputId}
              value={code}
              onChange={setCode}
              length={totpCodeLength}
              disabled={loading && setup == null}
              aria-label={verifyTitle}
              aria-invalid={setupError ? true : undefined}
              cellClassName="h-12 w-10 text-lg font-normal sm:w-10"
            />
            {setupError ? (
              <p className="text-sm leading-5 text-status-error-text" role="alert">{setupError}</p>
            ) : null}
          </div>
        </div>
      </Section>
    </form>
  )
}
