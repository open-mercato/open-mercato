"use client"
import { useCallback, useEffect, useRef, useState } from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import type { LoginFormWidgetContext } from '@open-mercato/core/modules/auth/frontend/login-injection'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { Button } from '@open-mercato/ui/primitives/button'
import { buildSsoInitiateUrl, type SsoTarget } from '../../../lib/initiate-url'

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
  handoff?: string
}



export default function SsoLoginWidget({ context }: InjectionWidgetComponentProps<LoginFormWidgetContext>) {
  const t = useT()
  const translate = useCallback(
    (key: string, fallback: string) => translateWithFallback(t, key, fallback),
    [t],
  )
  const [ssoTarget, setSsoTarget] = useState<SsoTarget | null>(null)
  const lastCheckedEmail = useRef('')
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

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

  const checkHrd = useCallback(async (email: string, tenantId: string | null) => {
    const lookupKey = `${tenantId ?? ''}|${email}`
    if (!email || !email.includes('@')) {
      context.setAuthOverridePending?.(false)
      context.setAuthOverride(null)
      setSsoTarget(null)
      lastCheckedEmail.current = ''
      return
    }

    if (lookupKey === lastCheckedEmail.current) {
      context.setAuthOverridePending?.(false)
      return
    }
    lastCheckedEmail.current = lookupKey
    setSsoTarget(null)

    try {
      const body: Record<string, string> = { email }
      if (tenantId) {
        body.tenantId = tenantId
      }

      const res = await apiCall<HrdResponse>(
        '/api/sso/hrd',
        { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      )

      if (lastCheckedEmail.current !== lookupKey) return
      if (res.result?.hasSso && res.result.configId) {
        setSsoTarget({ configId: res.result.configId, handoff: res.result.handoff ?? null })
      } else {
        setSsoTarget(null)
      }
    } catch {
      setSsoTarget(null)
    } finally {
      context.setAuthOverride(null)
      context.setAuthOverridePending?.(false)
    }
  }, [context])

  const startSso = useCallback(() => {
    if (!ssoTarget) return
    const returnUrl = context.searchParams.get('returnUrl') || '/backend'
    window.location.href = buildSsoInitiateUrl(ssoTarget, returnUrl)
  }, [context.searchParams, ssoTarget])

  useEffect(() => {
    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current)
    }

    if (`${context.tenantId ?? ''}|${context.email}` !== lastCheckedEmail.current) setSsoTarget(null)
    if (!context.email) {
      context.setAuthOverridePending?.(false)
      context.setAuthOverride(null)
      lastCheckedEmail.current = ''
      return
    }

    debounceTimer.current = setTimeout(() => {
      void checkHrd(context.email, context.tenantId)
    }, HRD_DEBOUNCE_MS)

    return () => {
      if (debounceTimer.current) {
        clearTimeout(debounceTimer.current)
      }
    }
  }, [context.email, context.tenantId, checkHrd])

  useEffect(() => () => {
    context.setAuthOverridePending?.(false)
  }, [context])

  if (!ssoTarget) return null

  return (
    <div className="flex flex-col gap-2 rounded-md border border-status-info-border bg-status-info-bg px-3 py-2" data-testid="sso-login-option">
      <p className="text-center text-xs text-status-info-text">
        {translate('sso.login.ssoAvailable', 'Single sign-on is available for this email domain.')}
      </p>
      <Button type="button" variant="outline" className="w-full" onClick={startSso} data-testid="sso-login-continue">
        {translate('sso.login.continueWithSso', 'Continue with SSO')}
      </Button>
    </div>
  )
}
