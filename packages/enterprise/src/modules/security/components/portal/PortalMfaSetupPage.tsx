'use client'

import * as React from 'react'
import Link from 'next/link'
import { Fingerprint, Loader2, Smartphone } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { replaceWithPageReload } from '@open-mercato/shared/lib/navigation/pageReload'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { StepIndicator, type StepIndicatorStep } from '@open-mercato/ui/primitives/step-indicator'
import PortalReauthDialog from './PortalReauthDialog'
import PortalRecoveryCodes from './PortalRecoveryCodes'
import PortalTotpSetupForm from './PortalTotpSetupForm'
import {
  PORTAL_MFA_PASSWORD_REQUIRED_CODE,
  PORTAL_PASSKEY_PROVIDER,
  PORTAL_SUPPORTED_PROVIDER_TYPES,
  PORTAL_TOTP_PROVIDER,
  confirmPortalMfaSetup,
  portalMfaPath,
  readErrorCode,
  readErrorMessage,
  readErrorStatus,
  readTotpSetup,
  registerPortalPasskey,
  resolvePortalRedirect,
  startPortalMfaSetup,
  type PortalMfaConfirmResult,
  type PortalMfaProvider,
  type PortalMfaProvidersResponse,
  type PortalMfaReauth,
  type PortalMfaStatus,
  type PortalTotpSetupData,
} from './portalMfaClient'

type PortalMfaSetupPageProps = {
  orgSlug: string
}

type PendingChallengeResponse = {
  step: 'challenge' | 'enroll'
}

type SetupStep = 'choose' | 'setup' | 'codes'

type SetupMode = 'pending' | 'grace'

type LoadState =
  | { phase: 'loading' }
  | { phase: 'ready'; mode: SetupMode; providers: PortalMfaProvider[]; enrolled: boolean }
  | { phase: 'expired' }
  | { phase: 'error' }

const EXPIRED_STATUSES = new Set([401, 410])
const STEP_ORDER: SetupStep[] = ['choose', 'setup', 'codes']

function stepStatus(step: SetupStep, current: SetupStep): StepIndicatorStep['status'] {
  const stepIndex = STEP_ORDER.indexOf(step)
  const currentIndex = STEP_ORDER.indexOf(current)
  if (stepIndex < currentIndex) return 'complete'
  return stepIndex === currentIndex ? 'current' : 'pending'
}

export default function PortalMfaSetupPage({ orgSlug }: PortalMfaSetupPageProps) {
  const t = useT()
  const loginPath = `/${orgSlug}/portal/login`
  const dashboardPath = `/${orgSlug}/portal/dashboard`
  const [loadState, setLoadState] = React.useState<LoadState>({ phase: 'loading' })
  const [step, setStep] = React.useState<SetupStep>('choose')
  const [providerType, setProviderType] = React.useState<string | null>(null)
  const [totpSetup, setTotpSetup] = React.useState<PortalTotpSetupData | null>(null)
  const [working, setWorking] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [recoveryCodes, setRecoveryCodes] = React.useState<string[]>([])
  const [redirect, setRedirect] = React.useState(dashboardPath)
  const [acknowledged, setAcknowledged] = React.useState(false)
  const [pendingReauthProvider, setPendingReauthProvider] = React.useState<string | null>(null)

  React.useEffect(() => {
    let cancelled = false
    const loadProviders = async (mode: SetupMode, enrolled: boolean) => {
      const providers = await apiCall<PortalMfaProvidersResponse>(portalMfaPath('providers'))
      if (cancelled) return
      if (!providers.ok || !providers.result) {
        setLoadState(EXPIRED_STATUSES.has(providers.status) ? { phase: 'expired' } : { phase: 'error' })
        return
      }
      const supported = (providers.result.providers ?? [])
        .filter((provider) => PORTAL_SUPPORTED_PROVIDER_TYPES.includes(provider.type))
      setLoadState({ phase: 'ready', mode, providers: supported, enrolled })
    }
    const load = async () => {
      const challenge = await apiCall<PendingChallengeResponse>(portalMfaPath('challenge'), { cache: 'no-store' })
      if (cancelled) return
      if (challenge.ok && challenge.result) {
        if (challenge.result.step !== 'enroll') {
          replaceWithPageReload(`/${orgSlug}/portal/mfa/challenge`)
          return
        }
        await loadProviders('pending', false)
        return
      }
      if (EXPIRED_STATUSES.has(challenge.status)) {
        const status = await apiCall<PortalMfaStatus>(portalMfaPath('status'))
        if (cancelled) return
        if (status.ok && status.result) {
          if (status.result.enforced && !status.result.compliant) {
            await loadProviders('grace', status.result.enrolled)
            return
          }
          if (status.result.compliant) {
            replaceWithPageReload(dashboardPath)
            return
          }
        }
      }
      setLoadState(EXPIRED_STATUSES.has(challenge.status) ? { phase: 'expired' } : { phase: 'error' })
    }
    load().catch(() => {
      if (!cancelled) setLoadState({ phase: 'error' })
    })
    return () => {
      cancelled = true
    }
  }, [dashboardPath, orgSlug])

  const failureMessage = React.useCallback((failure: unknown, fallback: string): string => {
    const status = readErrorStatus(failure)
    if (status === 410) {
      setLoadState({ phase: 'expired' })
    }
    return readErrorMessage(failure, fallback)
  }, [])

  const completeEnrollment = React.useCallback((result: PortalMfaConfirmResult) => {
    const target = resolvePortalRedirect(result.redirect, dashboardPath, orgSlug)
    const codes = Array.isArray(result.recoveryCodes) ? result.recoveryCodes : []
    if (codes.length === 0) {
      replaceWithPageReload(target)
      return
    }
    setRedirect(target)
    setRecoveryCodes(codes)
    setAcknowledged(false)
    setStep('codes')
  }, [dashboardPath, orgSlug])

  const isGraceMode = loadState.phase === 'ready' && loadState.mode === 'grace'
  const isGraceEnrolled = loadState.phase === 'ready' && loadState.mode === 'grace' && loadState.enrolled

  const chooseTotp = React.useCallback(async (reauth?: PortalMfaReauth) => {
    if (isGraceMode && !reauth) {
      setError(null)
      setPendingReauthProvider(PORTAL_TOTP_PROVIDER)
      return
    }
    setWorking(true)
    setError(null)
    try {
      const start = await startPortalMfaSetup(PORTAL_TOTP_PROVIDER, reauth ? { reauth } : {})
      setTotpSetup(readTotpSetup(start))
      setProviderType(PORTAL_TOTP_PROVIDER)
      setStep('setup')
    } catch (failure) {
      setError(failureMessage(failure, t('security.portal.setup.startError', 'Could not start the setup. Please try again.')))
    } finally {
      setWorking(false)
    }
  }, [failureMessage, isGraceMode, t])

  const choosePasskey = React.useCallback(() => {
    setProviderType(PORTAL_PASSKEY_PROVIDER)
    setError(null)
    setStep('setup')
  }, [])

  const confirmTotp = React.useCallback(async (code: string) => {
    if (!totpSetup) return
    setWorking(true)
    setError(null)
    try {
      completeEnrollment(await confirmPortalMfaSetup(PORTAL_TOTP_PROVIDER, totpSetup.setupId, { code }))
    } catch (failure) {
      setError(failureMessage(failure, t('security.portal.setup.confirmError', 'That code did not work. Please try again.')))
    } finally {
      setWorking(false)
    }
  }, [completeEnrollment, failureMessage, t, totpSetup])

  const registerPasskey = React.useCallback(async (reauth?: PortalMfaReauth) => {
    if (isGraceMode && !reauth) {
      setError(null)
      setPendingReauthProvider(PORTAL_PASSKEY_PROVIDER)
      return
    }
    setWorking(true)
    setError(null)
    try {
      completeEnrollment(await registerPortalPasskey(reauth))
    } catch (failure) {
      setError(failureMessage(failure, t('security.portal.passkey.error', 'Passkey registration failed. Please try again.')))
    } finally {
      setWorking(false)
    }
  }, [completeEnrollment, failureMessage, isGraceMode, t])

  const submitGraceReauth = React.useCallback(async (reauth: PortalMfaReauth): Promise<string | null> => {
    if (!pendingReauthProvider) return null
    try {
      if (pendingReauthProvider === PORTAL_TOTP_PROVIDER) {
        const start = await startPortalMfaSetup(PORTAL_TOTP_PROVIDER, { reauth })
        setTotpSetup(readTotpSetup(start))
        setProviderType(PORTAL_TOTP_PROVIDER)
        setStep('setup')
      } else {
        completeEnrollment(await registerPortalPasskey(reauth))
      }
      setPendingReauthProvider(null)
      return null
    } catch (failure) {
      if (readErrorCode(failure) === PORTAL_MFA_PASSWORD_REQUIRED_CODE) {
        return t('security.portal.reauth.passwordRequired', 'Set a password for your account before adding a sign-in method.')
      }
      const status = readErrorStatus(failure)
      if (status === 403) return t('security.portal.reauth.failed', 'We could not verify it is you. Please try again.')
      if (status === 429) return t('security.portal.challenge.tooManyAttempts', 'Too many failed attempts. Try again later.')
      return failureMessage(failure, t('security.portal.setup.startError', 'Could not start the setup. Please try again.'))
    }
  }, [completeEnrollment, failureMessage, pendingReauthProvider, t])

  const backToChoice = React.useCallback(() => {
    setStep('choose')
    setProviderType(null)
    setTotpSetup(null)
    setError(null)
  }, [])

  if (loadState.phase === 'loading') {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (loadState.phase === 'expired' || loadState.phase === 'error') {
    return (
      <div className="mx-auto w-full max-w-md py-12" data-testid="portal-mfa-setup-expired">
        <ErrorMessage
          label={loadState.phase === 'expired'
            ? t('security.portal.challenge.expired.title', 'Your sign-in expired')
            : t('security.portal.challenge.loadError', 'We could not load your sign-in. Please try again.')}
          description={loadState.phase === 'expired'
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

  const steps: StepIndicatorStep[] = [
    { id: 'choose', label: t('security.portal.setup.steps.choose', 'Choose method'), status: stepStatus('choose', step) },
    { id: 'setup', label: t('security.portal.setup.steps.setup', 'Set up & confirm'), status: stepStatus('setup', step) },
    { id: 'codes', label: t('security.portal.setup.steps.codes', 'Save codes'), status: stepStatus('codes', step) },
  ]

  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-6" data-testid="portal-mfa-setup">
      <StepIndicator steps={steps} size="sm" />
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-bold tracking-tight">{t('security.portal.setup.title', 'Set up two-step verification')}</h1>
        <p className="text-sm text-muted-foreground">
          {t('security.portal.setup.description', 'Your organization requires two-step verification to access the portal.')}
        </p>
      </div>

      {step === 'choose' ? (
        <div className="flex flex-col gap-3">
          {loadState.providers.length === 0 ? (
            <Alert status="warning">
              <AlertDescription>
                {t('security.portal.setup.noProviders', 'No verification methods are available. Please contact support.')}
              </AlertDescription>
            </Alert>
          ) : null}
          {loadState.providers.map((provider) => {
            const isTotp = provider.type === PORTAL_TOTP_PROVIDER
            return (
              <Button
                key={provider.type}
                type="button"
                variant="outline"
                className="h-auto justify-start gap-3 py-3"
                disabled={working}
                onClick={() => { if (isTotp) void chooseTotp(); else choosePasskey() }}
              >
                {isTotp ? <Smartphone className="size-4" aria-hidden="true" /> : <Fingerprint className="size-4" aria-hidden="true" />}
                {isTotp
                  ? t('security.portal.methods.totp', 'Authenticator app')
                  : t('security.portal.methods.passkey', 'Passkey')}
              </Button>
            )
          })}
          {error ? (
            <Alert status="error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}

      {step === 'setup' && providerType === PORTAL_TOTP_PROVIDER && totpSetup ? (
        <PortalTotpSetupForm
          setup={totpSetup}
          submitting={working}
          error={error}
          onConfirm={(code) => { void confirmTotp(code) }}
          onCancel={backToChoice}
          cancelLabel={t('security.portal.actions.back', 'Back')}
        />
      ) : null}

      {step === 'setup' && providerType === PORTAL_PASSKEY_PROVIDER ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground">
            {t('security.portal.passkey.description', "Use your device's fingerprint, face or screen lock to sign in.")}
          </p>
          {error ? (
            <Alert status="error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" onClick={backToChoice} disabled={working}>
              {t('security.portal.actions.back', 'Back')}
            </Button>
            <Button type="button" onClick={() => { void registerPasskey() }} disabled={working}>
              {working ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
              {t('security.portal.passkey.register', 'Register passkey')}
            </Button>
          </div>
        </div>
      ) : null}

      {step === 'codes' ? (
        <div className="flex flex-col gap-4">
          <PortalRecoveryCodes codes={recoveryCodes} acknowledged={acknowledged} onAcknowledgedChange={setAcknowledged} />
          <div className="flex justify-end">
            <Button type="button" disabled={!acknowledged} onClick={() => replaceWithPageReload(redirect)}>
              {t('security.portal.actions.continue', 'Continue')}
            </Button>
          </div>
        </div>
      ) : null}

      {step !== 'codes' ? (
        <Link
          href={isGraceMode ? dashboardPath : loginPath}
          className="self-center text-sm text-muted-foreground underline underline-offset-4 hover:opacity-80"
        >
          {isGraceMode
            ? t('security.portal.actions.backToDashboard', 'Back to dashboard')
            : t('security.portal.actions.backToSignIn', 'Back to sign in')}
        </Link>
      ) : null}

      <PortalReauthDialog
        open={pendingReauthProvider !== null}
        description={isGraceEnrolled
          ? t('security.portal.reauth.addDescription', 'Confirm it is you to add another verification method.')
          : t('security.portal.reauth.addFirstDescription', 'Enter your current password to add your first verification method.')}
        allowTotp={isGraceEnrolled}
        allowPasskey={isGraceEnrolled}
        onSubmit={submitGraceReauth}
        onClose={() => setPendingReauthProvider(null)}
      />
    </div>
  )
}
