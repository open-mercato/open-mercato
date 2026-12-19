'use client'

import * as React from 'react'
import { Loader2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Section } from '@open-mercato/ui/blocks/section'
import { Button } from '@open-mercato/ui/primitives/button'
import { DigitInput } from '@open-mercato/ui/primitives/digit-input'
import { Label } from '@open-mercato/ui/primitives/label'
import type { MfaMethod } from '../types'
import MfaEnabledMethodSection from './MfaEnabledMethodSection'
import { useMfaMutation } from './hooks/useMfaMutation'
import { buildMfaApiPath, useMfaApiBase } from './mfa-api-context'

type OtpEmailProviderDetailsProps = {
  methods?: MfaMethod[]
  saving?: boolean
  onRemoveMethod?: (method: MfaMethod) => Promise<void>
  onMethodsChanged?: () => Promise<void>
}

type OtpSetupResponse = {
  setupId?: string
  clientData?: Record<string, unknown>
}

type OtpConfirmResponse = {
  ok?: boolean
  recoveryCodes?: string[]
}

const emailCodeLength = 6
const emailCodePattern = /^\d{6}$/

function readMetadataEmail(method: MfaMethod): string | null {
  const emailValue = method.providerMetadata?.email
  if (typeof emailValue !== 'string' || emailValue.length === 0) return null
  return emailValue
}

export default function OtpEmailProviderDetails({
  methods = [],
  saving = false,
  onRemoveMethod,
  onMethodsChanged,
}: OtpEmailProviderDetailsProps) {
  const t = useT()
  const apiBase = useMfaApiBase()
  const mutateMfa = useMfaMutation()
  const [loading, setLoading] = React.useState(false)
  const [setupId, setSetupId] = React.useState<string | null>(null)
  const [code, setCode] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const codeInputId = React.useId()

  const configuredMethod = methods[0] ?? null
  const configuredEmail = configuredMethod ? readMetadataEmail(configuredMethod) : null

  const handleEnable = React.useCallback(async () => {
    if (loading || configuredMethod) return
    setLoading(true)
    setError(null)
    try {
      const setup = await mutateMfa<OtpSetupResponse>(
        buildMfaApiPath(apiBase, 'provider', 'otp_email'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      )
      if (!setup.setupId) {
        throw new Error(t('security.api.errors.mfaRequestFailed'))
      }
      setSetupId(setup.setupId)
      setCode('')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('security.api.errors.mfaRequestFailed'))
    } finally {
      setLoading(false)
    }
  }, [apiBase, configuredMethod, loading, mutateMfa, t])

  const confirmSetup = React.useCallback(async () => {
    if (!setupId || loading || !emailCodePattern.test(code)) return
    setLoading(true)
    setError(null)
    try {
      await mutateMfa<OtpConfirmResponse>(
        buildMfaApiPath(apiBase, 'provider', 'otp_email'),
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            setupId,
            payload: { code },
          }),
        },
      )
      setSetupId(null)
      setCode('')
      await onMethodsChanged?.()
      flash(t('security.profile.mfa.providers.otpEmail.enabled', 'Email OTP enabled.'), 'success')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('security.api.errors.mfaRequestFailed'))
    } finally {
      setLoading(false)
    }
  }, [apiBase, code, loading, mutateMfa, onMethodsChanged, setupId, t])

  const cancelSetup = React.useCallback(() => {
    setSetupId(null)
    setCode('')
    setError(null)
  }, [])

  if (configuredMethod) {
    return (
      <MfaEnabledMethodSection
        method={configuredMethod}
        detail={configuredEmail ?? configuredMethod.label}
        disabled={saving || loading}
        onRemove={onRemoveMethod}
      />
    )
  }

  const title = t('security.profile.mfa.status.notSetUp', 'Not set up')
  const errorLine = error ? (
    <p className="text-sm leading-5 text-status-error-text" role="alert">{error}</p>
  ) : null

  if (!setupId) {
    return (
      <Section
        title={title}
        icon="mail"
        headerTrailing={(
          <Button
            type="button"
            size="sm"
            className="font-normal"
            disabled={loading || saving}
            onClick={() => {
              void handleEnable()
            }}
          >
            {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
            {t('security.profile.mfa.method.enable', 'Turn on')}
          </Button>
        )}
      >
        {errorLine ? <div className="pl-6">{errorLine}</div> : null}
      </Section>
    )
  }

  const codeLabel = t('security.login.mfaChallenge.otpEmail.codeLabel', 'Verification code')
  const canConfirm = !loading && emailCodePattern.test(code)

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void confirmSetup()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          cancelSetup()
          return
        }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          void confirmSetup()
        }
      }}
    >
      <Section
        title={title}
        icon="mail"
        footer={(
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="font-normal"
              disabled={loading}
              onClick={cancelSetup}
            >
              {t('ui.actions.cancel', 'Cancel')}
            </Button>
            <Button type="submit" size="sm" className="font-normal" disabled={!canConfirm}>
              {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
              {t('security.profile.mfa.generic.confirm', 'Confirm setup')}
            </Button>
          </>
        )}
      >
        <div className="flex flex-col items-start gap-3 pl-6">
          <Label htmlFor={codeInputId} className="text-sm font-normal leading-5 text-foreground">
            {t(
              'security.login.mfaChallenge.otpEmail.description',
              'Enter the 6-digit code sent to your email address.',
            )}
          </Label>
          <DigitInput
            id={codeInputId}
            value={code}
            onChange={setCode}
            length={emailCodeLength}
            autoFocus
            aria-label={codeLabel}
            aria-invalid={error ? true : undefined}
            cellClassName="h-12 w-10 text-lg font-normal sm:w-10"
          />
          {errorLine}
        </div>
      </Section>
    </form>
  )
}
