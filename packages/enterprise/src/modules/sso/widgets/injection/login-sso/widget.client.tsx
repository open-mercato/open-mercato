"use client"
import { useCallback, useEffect, useRef, useState } from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import type { LoginFormWidgetContext } from '@open-mercato/core/modules/auth/frontend/login-injection'
import { Button } from '@open-mercato/ui/primitives/button'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'

const SSO_ERROR_CODES = [
  'sso_failed',
  'sso_missing_config',
  'sso_email_not_verified',
  'sso_state_missing',
  'sso_idp_error',
  'sso_missing_params',
] as const

const HRD_DEBOUNCE_MS = 300

type HrdResponse = {
  hasSso: boolean
  configId?: string
  protocol?: string
  initiationToken?: string
}

type SsoCandidate = {
  configId: string
  initiationToken: string | null
  tenantId: string | null
}

export default function SsoLoginWidget({ context }: InjectionWidgetComponentProps<LoginFormWidgetContext>) {
  const t = useT()
  const translate = useCallback(
    (key: string, fallback: string) => translateWithFallback(t, key, fallback),
    [t],
  )
  const [ssoCandidate, setSsoCandidate] = useState<SsoCandidate | null>(null)
  const requestSeqRef = useRef(0)
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const errorParam = context.searchParams.get('error')
    if (!errorParam) return

    const errorMessages: Record<string, string> = {
      sso_failed: translate('sso.login.errors.failed', 'SSO login failed. Please try again.'),
      sso_missing_config: translate('sso.login.errors.missingConfig', 'SSO is not configured for this account.'),
      sso_email_not_verified: translate('sso.login.errors.emailNotVerified', 'Your email address is not verified by the identity provider. Please verify your email and try again.'),
      sso_state_missing: translate('sso.login.errors.stateMissing', 'SSO session expired. Please try again.'),
      sso_idp_error: translate('sso.login.errors.idpError', 'The identity provider returned an error. Please try again or contact your administrator.'),
      sso_missing_params: translate('sso.login.errors.missingParams', 'SSO callback was incomplete. Please try again.'),
    }

    if (SSO_ERROR_CODES.includes(errorParam as typeof SSO_ERROR_CODES[number])) {
      context.setError(errorMessages[errorParam] ?? errorMessages.sso_failed)
    }
  }, [context.searchParams, context.setError, translate])

  const checkHrd = useCallback(async (email: string, tenantId: string | null, seq: number) => {
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller

    try {
      const body: Record<string, string> = { email }
      if (tenantId) {
        body.tenantId = tenantId
      }

      const res = await apiCall<HrdResponse>(
        '/api/sso/hrd',
        {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
        },
      )

      if (seq !== requestSeqRef.current) return

      if (res.ok && res.result?.hasSso && res.result.configId) {
        setSsoCandidate({
          configId: res.result.configId,
          initiationToken: res.result.initiationToken ?? null,
          tenantId,
        })
      } else {
        setSsoCandidate(null)
      }
    } catch {
      if (seq === requestSeqRef.current) {
        setSsoCandidate(null)
      }
    }
  }, [])

  useEffect(() => {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
      debounceTimer.current = null
    }
    abortControllerRef.current?.abort()

    const seq = ++requestSeqRef.current
    // Immediately clear any prior SSO candidate when email or tenant changes so a stale action never persists.
    setSsoCandidate(null)

    const trimmedEmail = context.email.trim()
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      return
    }

    const currentTenantId = context.tenantId ?? null
    debounceTimer.current = setTimeout(() => {
      void checkHrd(trimmedEmail, currentTenantId, seq)
    }, HRD_DEBOUNCE_MS)

    return () => {
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current)
        debounceTimer.current = null
      }
      abortControllerRef.current?.abort()
    }
  }, [context.email, context.tenantId, checkHrd])

  const handleContinueWithSso = useCallback(() => {
    if (!ssoCandidate) return
    const returnUrl = context.searchParams.get('returnUrl') || context.searchParams.get('redirect') || '/backend'
    const params = new URLSearchParams()
    if (ssoCandidate.initiationToken) {
      params.set('handoff', ssoCandidate.initiationToken)
    } else {
      params.set('configId', ssoCandidate.configId)
    }
    if (ssoCandidate.tenantId) {
      params.set('tenantId', ssoCandidate.tenantId)
    }
    params.set('returnUrl', returnUrl)
    window.location.href = `/api/sso/initiate?${params.toString()}`
  }, [ssoCandidate, context.searchParams])

  if (!ssoCandidate) return null

  return (
    <div
      data-testid="sso-login-option"
      className="rounded-md border border-status-info-border bg-status-info-bg px-3 py-3 text-center space-y-2"
    >
      <p className="text-xs font-medium text-status-info-text">
        {translate('sso.login.ssoEnabled', 'SSO is enabled for this account')}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="sso-login-continue-button"
        className="w-full"
        onClick={handleContinueWithSso}
      >
        {translate('sso.login.continueWithSso', 'Continue with SSO')}
      </Button>
    </div>
  )
}
