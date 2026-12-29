'use client'

import * as React from 'react'
import { Fingerprint, KeyRound, Plus, RefreshCw, Smartphone, Trash2 } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { replaceWithPageReload } from '@open-mercato/shared/lib/navigation/pageReload'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { usePortalContext } from '@open-mercato/ui/portal/PortalContext'
import { PortalCard, PortalCardDivider, PortalCardHeader } from '@open-mercato/ui/portal/components/PortalCard'
import { PortalPageHeader } from '@open-mercato/ui/portal/components/PortalPageHeader'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { formatDisplayDate, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import PortalMfaGraceNotice from './PortalMfaGraceNotice'
import PortalReauthDialog from './PortalReauthDialog'
import PortalRecoveryCodes from './PortalRecoveryCodes'
import PortalTotpSetupForm from './PortalTotpSetupForm'
import {
  PORTAL_MFA_PASSWORD_REQUIRED_CODE,
  PORTAL_PASSKEY_PROVIDER,
  PORTAL_TOTP_PROVIDER,
  confirmPortalMfaSetup,
  isPortalMfaGraceActive,
  portalMfaPath,
  readErrorCode,
  readErrorMessage,
  readErrorStatus,
  readTotpSetup,
  registerPortalPasskey,
  startPortalMfaSetup,
  type PortalMfaConfirmResult,
  type PortalMfaMethod,
  type PortalMfaMethodsResponse,
  type PortalMfaProvider,
  type PortalMfaProvidersResponse,
  type PortalMfaReauth,
  type PortalMfaStatus,
  type PortalTotpSetupData,
} from './portalMfaClient'

type PortalSecurityPageProps = {
  orgSlug: string
}

type SecurityData = {
  methods: PortalMfaMethod[]
  recoveryCodesRemaining: number
  status: PortalMfaStatus | null
  providers: PortalMfaProvider[]
}

type ReauthAction =
  | { kind: 'remove'; method: PortalMfaMethod }
  | { kind: 'regenerate' }
  | { kind: 'add'; providerType: string }

type SecurityPageNotice = { status: 'success' | 'error'; message: string }

function formatDate(value: string | null, locale: string, settings: DisplaySettings): string | null {
  return formatDisplayDate(value, locale || undefined, settings)
}

export default function PortalSecurityPage({ orgSlug }: PortalSecurityPageProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const { auth } = usePortalContext()
  const { user, loading: authLoading } = auth
  const [data, setData] = React.useState<SecurityData | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [notice, setNotice] = React.useState<SecurityPageNotice | null>(null)
  const [reauthAction, setReauthAction] = React.useState<ReauthAction | null>(null)
  const [totpSetup, setTotpSetup] = React.useState<PortalTotpSetupData | null>(null)
  const [totpError, setTotpError] = React.useState<string | null>(null)
  const [working, setWorking] = React.useState(false)
  const [recoveryCodes, setRecoveryCodes] = React.useState<string[]>([])

  React.useEffect(() => {
    if (!authLoading && !user) {
      replaceWithPageReload(`/${orgSlug}/portal/login`)
    }
  }, [authLoading, orgSlug, user])

  const reload = React.useCallback(async () => {
    try {
      const [methods, status, providers] = await Promise.all([
        apiCall<PortalMfaMethodsResponse>(portalMfaPath('methods')),
        apiCall<PortalMfaStatus>(portalMfaPath('status')),
        apiCall<PortalMfaProvidersResponse>(portalMfaPath('providers')),
      ])
      if (!methods.ok || !methods.result) {
        setLoadFailed(true)
        return
      }
      setLoadFailed(false)
      setData({
        methods: Array.isArray(methods.result.methods) ? methods.result.methods : [],
        recoveryCodesRemaining: methods.result.recoveryCodesRemaining ?? 0,
        status: status.ok ? status.result : null,
        providers: providers.ok && Array.isArray(providers.result?.providers) ? providers.result.providers : [],
      })
    } catch {
      setLoadFailed(true)
    }
  }, [])

  React.useEffect(() => {
    if (!user) return
    void reload()
  }, [reload, user])

  const methodLabel = React.useCallback((type: string): string => {
    if (type === PORTAL_TOTP_PROVIDER) return t('security.portal.methods.totp', 'Authenticator app')
    if (type === PORTAL_PASSKEY_PROVIDER) return t('security.portal.methods.passkey', 'Passkey')
    return type
  }, [t])

  const handleEnrolled = React.useCallback(async (result: PortalMfaConfirmResult) => {
    const codes = Array.isArray(result.recoveryCodes) ? result.recoveryCodes : []
    setRecoveryCodes(codes)
    setNotice({ status: 'success', message: t('security.portal.security.methodAdded', 'Verification method added.') })
    await reload()
  }, [reload, t])

  const actionFailure = React.useCallback((failure: unknown, fallback: string): string => {
    if (readErrorCode(failure) === PORTAL_MFA_PASSWORD_REQUIRED_CODE) {
      return t('security.portal.reauth.passwordRequired', 'Set a password for your account before adding a sign-in method.')
    }
    const status = readErrorStatus(failure)
    if (status === 403) return t('security.portal.reauth.failed', 'We could not verify it is you. Please try again.')
    if (status === 429) return t('security.portal.challenge.tooManyAttempts', 'Too many failed attempts. Try again later.')
    return readErrorMessage(failure, fallback)
  }, [t])

  const beginAdd = React.useCallback(async (providerType: string, reauth?: PortalMfaReauth) => {
    const body = reauth ? { reauth } : {}
    if (providerType === PORTAL_TOTP_PROVIDER) {
      const start = await startPortalMfaSetup(PORTAL_TOTP_PROVIDER, body)
      setTotpError(null)
      setTotpSetup(readTotpSetup(start))
      return
    }
    await handleEnrolled(await registerPortalPasskey(reauth))
  }, [handleEnrolled])

  const hasActiveMethods = (data?.methods.length ?? 0) > 0

  const startAdd = React.useCallback(async (providerType: string) => {
    setNotice(null)
    setRecoveryCodes([])
    if (!hasActiveMethods) {
      setReauthAction({ kind: 'add', providerType })
      return
    }
    setWorking(true)
    try {
      await beginAdd(providerType)
    } catch (failure) {
      if (readErrorStatus(failure) === 403) {
        setReauthAction({ kind: 'add', providerType })
      } else {
        setNotice({ status: 'error', message: actionFailure(failure, t('security.portal.setup.startError', 'Could not start the setup. Please try again.')) })
      }
    } finally {
      setWorking(false)
    }
  }, [actionFailure, beginAdd, hasActiveMethods, t])

  const confirmTotp = React.useCallback(async (code: string) => {
    if (!totpSetup) return
    setWorking(true)
    setTotpError(null)
    try {
      const result = await confirmPortalMfaSetup(PORTAL_TOTP_PROVIDER, totpSetup.setupId, { code })
      setTotpSetup(null)
      await handleEnrolled(result)
    } catch (failure) {
      setTotpError(readErrorMessage(failure, t('security.portal.setup.confirmError', 'That code did not work. Please try again.')))
    } finally {
      setWorking(false)
    }
  }, [handleEnrolled, t, totpSetup])

  const submitReauth = React.useCallback(async (reauth: PortalMfaReauth): Promise<string | null> => {
    if (!reauthAction) return null
    try {
      if (reauthAction.kind === 'remove') {
        await readApiResultOrThrow<{ ok: boolean }>(portalMfaPath('methods', reauthAction.method.id), {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reauth }),
        })
        setRecoveryCodes([])
        setNotice({ status: 'success', message: t('security.portal.security.methodRemoved', 'Verification method removed.') })
        await reload()
      } else if (reauthAction.kind === 'regenerate') {
        const result = await readApiResultOrThrow<{ recoveryCodes?: string[] }>(portalMfaPath('recovery-codes/regenerate'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reauth }),
        })
        setRecoveryCodes(Array.isArray(result.recoveryCodes) ? result.recoveryCodes : [])
        setNotice({ status: 'success', message: t('security.portal.security.codesRegenerated', 'New recovery codes generated. Your old codes no longer work.') })
        await reload()
      } else {
        await beginAdd(reauthAction.providerType, reauth)
      }
      setReauthAction(null)
      return null
    } catch (failure) {
      if (readErrorStatus(failure) === 409) {
        setReauthAction(null)
        setNotice({ status: 'error', message: t('security.portal.security.lastMethodRequired', 'This method is required by your organization. Add another method before removing it.') })
        return null
      }
      return actionFailure(failure, t('security.portal.security.actionError', 'Something went wrong. Please try again.'))
    }
  }, [actionFailure, beginAdd, reauthAction, reload, t])

  const reauthDescription = React.useMemo(() => {
    if (!reauthAction) return ''
    if (reauthAction.kind === 'remove') {
      return t('security.portal.reauth.removeDescription', 'Confirm it is you to remove {method}.', { method: reauthAction.method.label ?? methodLabel(reauthAction.method.type) })
    }
    if (reauthAction.kind === 'regenerate') {
      return t('security.portal.reauth.regenerateDescription', 'Confirm it is you to regenerate your recovery codes. Your old codes will stop working.')
    }
    if (!hasActiveMethods) {
      return t('security.portal.reauth.addFirstDescription', 'Enter your current password to add your first verification method.')
    }
    return t('security.portal.reauth.addDescription', 'Confirm it is you to add another verification method.')
  }, [hasActiveMethods, methodLabel, reauthAction, t])

  if (authLoading || (user && !data && !loadFailed)) {
    return <div className="flex items-center justify-center py-20"><Spinner /></div>
  }

  if (!user) return null

  if (loadFailed || !data) {
    return (
      <ErrorMessage
        label={t('security.portal.security.loadError', 'We could not load your security settings.')}
        action={(
          <Button type="button" variant="outline" size="sm" onClick={() => { void reload() }}>
            {t('security.portal.actions.retry', 'Try again')}
          </Button>
        )}
      />
    )
  }

  const { methods, status, providers } = data
  const enrolled = methods.length > 0
  const removalBlocked = status?.enforced === true && methods.length <= 1
  const hasTotpMethod = methods.some((method) => method.type === PORTAL_TOTP_PROVIDER)
  const totpProvider = providers.find((provider) => provider.type === PORTAL_TOTP_PROVIDER) ?? null
  const passkeyProvider = providers.find((provider) => provider.type === PORTAL_PASSKEY_PROVIDER) ?? null
  const canAddTotp = totpProvider !== null && (totpProvider.allowMultiple || !hasTotpMethod)
  const graceDeadline = isPortalMfaGraceActive(status) && status?.deadline ? status.deadline : null

  return (
    <div className="flex flex-col gap-8" data-testid="portal-security-page">
      <PortalPageHeader
        label={t('security.portal.security.label', 'Account')}
        title={t('security.portal.security.title', 'Security')}
        description={t('security.portal.security.description', 'Protect your account with a second step at sign-in.')}
      />

      {graceDeadline ? <PortalMfaGraceNotice deadline={graceDeadline} /> : null}

      {notice ? (
        <Alert status={notice.status} dismissible onDismiss={() => setNotice(null)} dismissAriaLabel={t('security.portal.actions.dismiss', 'Dismiss')}>
          <AlertDescription>{notice.message}</AlertDescription>
        </Alert>
      ) : null}

      <PortalCard>
        <PortalCardHeader
          title={t('security.portal.security.cardTitle', 'Two-step verification')}
          action={(
            <Badge variant={enrolled ? 'success' : 'neutral'}>
              {enrolled ? t('security.portal.security.on', 'On') : t('security.portal.security.off', 'Off')}
            </Badge>
          )}
        />
        <div className="flex flex-col">
          {methods.map((method) => {
            const added = formatDate(method.createdAt, locale, dateLocaleSettings)
            const lastUsed = formatDate(method.lastUsedAt, locale, dateLocaleSettings)
            const removeLabel = t('security.portal.security.removeMethod', 'Remove {method}', { method: method.label ?? methodLabel(method.type) })
            return (
              <React.Fragment key={method.id}>
                <div className="flex items-center justify-between gap-4 py-3" data-testid="portal-mfa-method-row">
                  <div className="flex min-w-0 items-center gap-3">
                    {method.type === PORTAL_PASSKEY_PROVIDER
                      ? <Fingerprint className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      : <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">
                        {method.label ? `${methodLabel(method.type)} · ${method.label}` : methodLabel(method.type)}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {[
                          added ? t('security.portal.security.addedOn', 'Added {date}', { date: added }) : null,
                          lastUsed
                            ? t('security.portal.security.lastUsed', 'Last used {date}', { date: lastUsed })
                            : t('security.portal.security.neverUsed', 'Never used'),
                        ].filter(Boolean).join(' · ')}
                      </p>
                    </div>
                  </div>
                  <SimpleTooltip
                    content={removalBlocked ? t('security.portal.security.lastMethodRequired', 'This method is required by your organization. Add another method before removing it.') : null}
                  >
                    <span>
                      <IconButton
                        type="button"
                        variant="ghost"
                        aria-label={removeLabel}
                        title={removalBlocked ? undefined : removeLabel}
                        disabled={removalBlocked || working}
                        onClick={() => {
                          setNotice(null)
                          setReauthAction({ kind: 'remove', method })
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                      </IconButton>
                    </span>
                  </SimpleTooltip>
                </div>
                <PortalCardDivider />
              </React.Fragment>
            )
          })}

          {canAddTotp ? (
            <div className="flex items-center justify-between gap-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-sm font-medium">{t('security.portal.methods.totp', 'Authenticator app')}</p>
                  <p className="text-xs text-muted-foreground">
                    {t('security.portal.methods.totpDescription', 'Google Authenticator, 1Password, Microsoft Authenticator and similar apps.')}
                  </p>
                </div>
              </div>
              <Button type="button" variant="outline" size="sm" disabled={working || totpSetup !== null} onClick={() => { void startAdd(PORTAL_TOTP_PROVIDER) }}>
                <Plus className="size-4" aria-hidden="true" />
                {t('security.portal.security.addTotp', 'Add authenticator app')}
              </Button>
            </div>
          ) : null}

          {passkeyProvider ? (
            <div className="flex items-center justify-between gap-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <Fingerprint className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-sm font-medium">{t('security.portal.methods.passkey', 'Passkey')}</p>
                  <p className="text-xs text-muted-foreground">
                    {t('security.portal.passkey.description', "Use your device's fingerprint, face or screen lock to sign in.")}
                  </p>
                </div>
              </div>
              <Button type="button" variant="outline" size="sm" disabled={working} onClick={() => { void startAdd(PORTAL_PASSKEY_PROVIDER) }}>
                <Plus className="size-4" aria-hidden="true" />
                {t('security.portal.security.addPasskey', 'Add passkey')}
              </Button>
            </div>
          ) : null}

          {enrolled ? (
            <>
              <PortalCardDivider />
              <div className="flex items-center justify-between gap-4 py-3">
                <div className="flex min-w-0 items-center gap-3">
                  <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{t('security.portal.security.recoveryCodes', 'Recovery codes')}</p>
                    <p className="text-xs text-muted-foreground" data-testid="portal-mfa-recovery-remaining">
                      {t('security.portal.security.recoveryRemaining', '{count} remaining', { count: data.recoveryCodesRemaining })}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={working}
                  onClick={() => {
                    setNotice(null)
                    setReauthAction({ kind: 'regenerate' })
                  }}
                >
                  <RefreshCw className="size-4" aria-hidden="true" />
                  {t('security.portal.security.regenerate', 'Regenerate')}
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </PortalCard>

      {totpSetup ? (
        <PortalCard>
          <PortalCardHeader title={t('security.portal.totp.title', 'Set up an authenticator app')} />
          <PortalTotpSetupForm
            setup={totpSetup}
            submitting={working}
            error={totpError}
            onConfirm={(code) => { void confirmTotp(code) }}
            onCancel={() => {
              setTotpSetup(null)
              setTotpError(null)
            }}
          />
        </PortalCard>
      ) : null}

      {recoveryCodes.length > 0 ? (
        <PortalCard>
          <PortalRecoveryCodes codes={recoveryCodes} />
          <div className="mt-4 flex justify-end">
            <Button type="button" onClick={() => setRecoveryCodes([])}>
              {t('security.portal.actions.done', 'Done')}
            </Button>
          </div>
        </PortalCard>
      ) : null}

      <PortalReauthDialog
        open={reauthAction !== null}
        description={reauthDescription}
        allowTotp={hasTotpMethod}
        allowPasskey={methods.some((method) => method.type === PORTAL_PASSKEY_PROVIDER)}
        onSubmit={submitReauth}
        onClose={() => setReauthAction(null)}
      />
    </div>
  )
}
