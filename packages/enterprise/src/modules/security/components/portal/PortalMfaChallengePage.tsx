'use client'

import * as React from 'react'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { navigateWithPageReload, replaceWithPageReload } from '@open-mercato/shared/lib/navigation/pageReload'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import MfaChallengePanel, { type MfaChallengeMethod, type MfaChallengeVerifiedResult } from '../MfaChallengePanel'
import { MfaApiBaseProvider } from '../mfa-api-context'
import {
  PORTAL_MFA_API_BASE,
  portalMfaPath,
  readAttemptsRemaining,
  readErrorStatus,
  resolvePortalRedirect,
} from './portalMfaClient'

type PortalMfaChallengePageProps = {
  orgSlug: string
}

type PortalChallengeResponse = {
  challengeId: string
  step: 'challenge' | 'enroll'
  availableMethods: MfaChallengeMethod[]
  allowRecoveryCode: boolean
}

type ChallengeState =
  | { phase: 'loading' }
  | { phase: 'ready'; challenge: PortalChallengeResponse }
  | { phase: 'expired' }
  | { phase: 'error' }

const EXPIRED_STATUSES = new Set([401, 410])

export default function PortalMfaChallengePage({ orgSlug }: PortalMfaChallengePageProps) {
  const t = useT()
  const containerRef = React.useRef<HTMLDivElement>(null)
  const [state, setState] = React.useState<ChallengeState>({ phase: 'loading' })
  const loginPath = `/${orgSlug}/portal/login`
  const dashboardPath = `/${orgSlug}/portal/dashboard`

  React.useEffect(() => {
    let cancelled = false
    apiCall<PortalChallengeResponse>(portalMfaPath('challenge'), { cache: 'no-store' })
      .then((call) => {
        if (cancelled) return
        if (!call.ok || !call.result) {
          setState(EXPIRED_STATUSES.has(call.status) ? { phase: 'expired' } : { phase: 'error' })
          return
        }
        if (call.result.step === 'enroll') {
          replaceWithPageReload(`/${orgSlug}/portal/mfa/setup`)
          return
        }
        setState({ phase: 'ready', challenge: call.result })
      })
      .catch(() => {
        if (!cancelled) setState({ phase: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [orgSlug])

  const backToLogin = React.useCallback(() => {
    navigateWithPageReload(loginPath)
  }, [loginPath])

  const handleVerified = React.useCallback((result: MfaChallengeVerifiedResult) => {
    replaceWithPageReload(resolvePortalRedirect(result.redirect, dashboardPath, orgSlug))
  }, [dashboardPath, orgSlug])

  const handleVerifyError = React.useCallback((error: unknown): string | null => {
    const status = readErrorStatus(error)
    if (status === 410) {
      setState({ phase: 'expired' })
      return null
    }
    if (status === 429) {
      return t('security.portal.challenge.tooManyAttempts', 'Too many failed attempts. Try again later.')
    }
    const attemptsRemaining = readAttemptsRemaining(error)
    if (status === 401 && attemptsRemaining !== null) {
      return t('security.portal.challenge.invalidCode', 'That code did not work. Attempts remaining: {count}.', { count: attemptsRemaining })
    }
    return null
  }, [t])

  React.useEffect(() => {
    if (state.phase !== 'ready') return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        backToLogin()
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        const form = containerRef.current?.querySelector('form')
        if (!form) return
        event.preventDefault()
        form.requestSubmit()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [backToLogin, state.phase])

  if (state.phase === 'loading') {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (state.phase === 'expired' || state.phase === 'error') {
    return (
      <div className="mx-auto w-full max-w-md py-12" data-testid="portal-mfa-challenge-expired">
        <ErrorMessage
          label={state.phase === 'expired'
            ? t('security.portal.challenge.expired.title', 'Your sign-in expired')
            : t('security.portal.challenge.loadError', 'We could not load your sign-in. Please try again.')}
          description={state.phase === 'expired'
            ? t('security.portal.challenge.expired.description', 'For your security, sign-in attempts expire. Please sign in again.')
            : undefined}
          action={(
            <Link href={loginPath} className="text-sm font-medium underline underline-offset-4 hover:opacity-80">
              {t('security.portal.actions.backToSignIn', 'Back to sign in')}
            </Link>
          )}
        />
      </div>
    )
  }

  const { challenge } = state
  return (
    <div className="mx-auto w-full max-w-sm" ref={containerRef}>
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold tracking-tight">{t('security.portal.challenge.title', 'Two-step verification')}</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {t('security.portal.challenge.description', 'Confirm it is you to finish signing in.')}
        </p>
      </div>
      <MfaApiBaseProvider base={PORTAL_MFA_API_BASE}>
        <MfaChallengePanel
          challengeId={challenge.challengeId}
          availableMethods={challenge.availableMethods}
          allowRecoveryCode={challenge.allowRecoveryCode}
          onBack={backToLogin}
          onVerified={handleVerified}
          onVerifyError={handleVerifyError}
        />
      </MfaApiBaseProvider>
      {!challenge.allowRecoveryCode ? (
        <p className="mt-4 text-center text-sm text-muted-foreground">
          {t('security.portal.challenge.noRecoveryCodes', 'No recovery codes left. If you cannot use your authenticator, contact support.')}
        </p>
      ) : null}
    </div>
  )
}
