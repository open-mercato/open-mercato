'use client'

import React from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { PasswordInput } from '@open-mercato/ui/primitives/password-input'
import { FormHeader } from '@open-mercato/ui/backend/forms'
import { LoadingMessage, ErrorMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { dismissRecordConflict, showRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate, formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { surfaceSsoAdminError } from '../../../../components/surfaceSsoAdminError'
import { requiresClientSecretReentry } from '../../../../lib/config-identity'

type Tab = 'general' | 'domains' | 'roles' | 'scim' | 'activity'

interface SsoConfigDetail {
  id: string
  name: string | null
  tenantId: string | null
  organizationId: string
  protocol: string
  issuer: string | null
  clientId: string | null
  hasClientSecret: boolean
  allowedDomains: string[]
  jitEnabled: boolean
  autoLinkByEmail: boolean
  isActive: boolean
  ssoRequired: boolean
  appRoleMappings: Record<string, string>
  mfaAssuranceAcrValues?: string[]
  mfaAssuranceAmrValues?: string[]
  hasActiveScimTokens: boolean
  createdAt: string
  updatedAt: string
}

type DomainProofStatus = 'unverified' | 'pending' | 'expired' | 'verified'

interface DomainVerificationRow {
  domain: string
  status: DomainProofStatus
  recordName: string
  recordValue: string | null
  challengeVersion: string | null
  challengeExpiresAt: string | null
  verifiedAt: string | null
  lastCheckedAt: string | null
  lastCheckResult: string | null
}

interface DomainVerificationState {
  ownershipEnforced: boolean
  domains: string[]
  verification: DomainVerificationRow[]
}

interface SsoIdentityRow {
  id: string
  userId: string
  idpEmail: string
  idpName: string | null
  provisioningMethod: string
  lastLoginAt: string | null
  createdAt: string
}

function domainCheckMessage(result: string, t: (key: string, fallback?: string) => string): string {
  if (result === 'mismatch') return t('sso.admin.domains.verification.result.mismatch', 'A TXT record exists but does not match the current value.')
  if (result === 'unavailable') return t('sso.admin.domains.verification.result.unavailable', 'DNS could not be reached. Try again shortly.')
  if (result === 'expired') return t('sso.admin.domains.verification.result.expired', 'This record expired. Create a new record.')
  return t('sso.admin.domains.verification.result.notFound', 'The TXT record was not found yet.')
}

function DomainStatusBadge({ status, t }: { status: DomainProofStatus; t: (key: string, fallback?: string) => string }) {
  const styles: Record<DomainProofStatus, string> = {
    verified: 'bg-status-success-bg text-status-success-text',
    pending: 'bg-status-warning-bg text-status-warning-text',
    expired: 'bg-status-error-bg text-status-error-text',
    unverified: 'bg-status-neutral-bg text-status-neutral-text',
  }
  const labels: Record<DomainProofStatus, string> = {
    verified: t('sso.admin.domains.verification.status.verified', 'Verified'),
    pending: t('sso.admin.domains.verification.status.pending', 'Verification pending'),
    expired: t('sso.admin.domains.verification.status.expired', 'Verification expired'),
    unverified: t('sso.admin.domains.verification.status.unverified', 'Not verified'),
  }
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${styles[status]}`} data-testid="sso-domain-status">
      {labels[status]}
    </span>
  )
}

function splitAssuranceValues(input: string): string[] {
  return Array.from(new Set(input.split(',').map((value) => value.trim()).filter((value) => value.length > 0)))
}

function joinAssuranceValues(values: string[] | undefined): string {
  return (values ?? []).join(', ')
}

function generalFields(config?: SsoConfigDetail) {
  return {
    name: config?.name ?? '',
    issuer: config?.issuer ?? '',
    clientId: config?.clientId ?? '',
    jitEnabled: config?.jitEnabled ?? true,
    autoLinkByEmail: config?.autoLinkByEmail ?? true,
    mfaAcrInput: joinAssuranceValues(config?.mfaAssuranceAcrValues),
    mfaAmrInput: joinAssuranceValues(config?.mfaAssuranceAmrValues),
  }
}

type GeneralFields = ReturnType<typeof generalFields>
type GeneralDraft = GeneralFields & { newClientSecret: string; conflict: boolean }

function refreshGeneralDraft(draft: GeneralDraft, previous: SsoConfigDetail | undefined, next: SsoConfigDetail): GeneralDraft {
  const incoming = generalFields(next)
  if (!previous) return { ...incoming, newClientSecret: '', conflict: false }

  const base = generalFields(previous)
  const merged: GeneralFields = { ...draft }
  const normalized = {
    ...draft,
    mfaAcrInput: joinAssuranceValues(splitAssuranceValues(draft.mfaAcrInput)),
    mfaAmrInput: joinAssuranceValues(splitAssuranceValues(draft.mfaAmrInput)),
  }
  let conflict = draft.conflict
  function mergeField<Field extends keyof GeneralFields>(field: Field) {
    const local = normalized[field]
    if (local === base[field]) merged[field] = incoming[field]
    else if (incoming[field] !== base[field] && incoming[field] !== local) conflict = true
  }
  for (const field of Object.keys(incoming) as Array<keyof GeneralFields>) mergeField(field)
  const identityChanged = base.issuer !== incoming.issuer
    || base.clientId !== incoming.clientId
    || previous.hasClientSecret !== next.hasClientSecret
  if (draft.newClientSecret && (identityChanged || previous.updatedAt !== next.updatedAt)) conflict = true
  return { ...merged, newClientSecret: draft.newClientSecret, conflict }
}

export default function SsoConfigDetailPage({ params }: { params?: { id?: string } }) {
  const configId = params?.id ?? ''
  const router = useRouter()
  const searchParams = useSearchParams()
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [config, setConfig] = React.useState<SsoConfigDetail | null>(null)
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [isNotFound, setIsNotFound] = React.useState(false)
  const [activeTab, setActiveTab] = React.useState<Tab>('general')
  const [showActivationBanner, setShowActivationBanner] = React.useState(searchParams?.get('created') === '1')
  const [activationError, setActivationError] = React.useState<string | null>(null)
  const [isActivating, setIsActivating] = React.useState(false)
  const [isDeleting, setIsDeleting] = React.useState(false)
  const [isMutatingDomains, setIsMutatingDomains] = React.useState(false)

  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: `sso-config:${configId ?? 'pending'}`,
  })
  const runMutationWithContext = React.useCallback(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>): Promise<T> => {
      return runMutation({
        operation,
        mutationPayload,
        context: { configId, retryLastMutation },
      })
    },
    [configId, retryLastMutation, runMutation],
  )
  const runConfigMutation = <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) =>
    runMutationWithContext(
      () => withScopedApiRequestHeaders(buildOptimisticLockHeader(config?.updatedAt), operation),
      mutationPayload,
    )

  // General tab form state
  const [draft, setDraft] = React.useState<GeneralDraft>(() => ({ ...generalFields(), newClientSecret: '', conflict: false }))
  const { name, issuer, clientId, newClientSecret, jitEnabled, autoLinkByEmail, mfaAcrInput, mfaAmrInput } = draft
  const editDraft = (patch: Partial<Omit<GeneralDraft, 'conflict'>>) =>
    setDraft((current) => ({ ...current, ...patch }))
  const [showSecretField, setShowSecretField] = React.useState(false)
  const [isSaving, setIsSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  // Domains tab state
  const [domainInput, setDomainInput] = React.useState('')
  const [domainError, setDomainError] = React.useState('')
  const [domainVerification, setDomainVerification] = React.useState<DomainVerificationState | null>(null)
  const [domainBusy, setDomainBusy] = React.useState<string | null>(null)

  const fetchConfig = React.useCallback(async (previous?: SsoConfigDetail) => {
    setIsLoading(true)
    setIsNotFound(false)
    const call = await apiCall<SsoConfigDetail>(`/api/sso/config/${configId}`)
    if (call.ok && call.result) {
      const next = call.result
      setConfig(next)
      setDraft((current) => refreshGeneralDraft(current, previous, next))
      if (!previous) {
        setShowSecretField(false)
        setSaveError(null)
      }
      setActivationError(null)
      setDomainError('')
      setError(null)
    } else if (call.status === 404) {
      setIsNotFound(true)
    } else {
      setError(t('sso.admin.error.loadFailed', 'Failed to load SSO configuration'))
    }
    setIsLoading(false)
  }, [configId, t])

  const refreshConfig = React.useCallback(() => fetchConfig(config ?? undefined), [config, fetchConfig])
  const showDraftConflict = React.useCallback(() => {
    showRecordConflict({
      message: t('ui.forms.flash.recordModified', 'This record was modified by someone else. Refresh and try again.'),
      currentUpdatedAt: config?.updatedAt,
      onRefresh: fetchConfig,
    })
  }, [config?.updatedAt, fetchConfig, t])
  React.useEffect(() => {
    if (draft.conflict) showDraftConflict()
  }, [draft.conflict, showDraftConflict])
  React.useEffect(() => { fetchConfig() }, [fetchConfig])
  React.useEffect(() => () => { dismissRecordConflict() }, [])

  const fetchDomainVerification = React.useCallback(async () => {
    const call = await apiCall<DomainVerificationState>(`/api/sso/config/${configId}/domains`)
    if (call.ok && call.result && Array.isArray(call.result.verification)) setDomainVerification(call.result)
  }, [configId])

  React.useEffect(() => {
    if (config) void fetchDomainVerification()
  }, [config, fetchDomainVerification])

  const handleIssueChallenge = async (domain: string) => {
    setDomainBusy(domain)
    try {
      await runMutationWithContext(
        () => apiCallOrThrow(
          `/api/sso/config/${configId}/domains/challenge`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ domain }),
          },
          { errorMessage: t('sso.admin.domains.verification.challengeFailed', 'Failed to create the verification record') },
        ),
        { domain },
      )
      await fetchDomainVerification()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.domains.verification.challengeFailed', 'Failed to create the verification record'), { onRefresh: fetchDomainVerification })
    } finally {
      setDomainBusy(null)
    }
  }

  const handleVerifyDomain = async (row: DomainVerificationRow) => {
    setDomainBusy(row.domain)
    try {
      const call = await runMutationWithContext(
        () => apiCallOrThrow<{ result: string }>(
          `/api/sso/config/${configId}/domains/verify`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ domain: row.domain, challengeVersion: row.challengeVersion ?? undefined }),
          },
          { errorMessage: t('sso.admin.domains.verification.checkFailed', 'Failed to check the DNS record') },
        ),
        { domain: row.domain },
      )
      if (call.result?.result === 'verified') {
        flash(t('sso.admin.domains.verification.verifiedFlash', 'Domain ownership verified'), 'success')
      } else {
        flash(t('sso.admin.domains.verification.stillPending', 'The verification record was not found yet. DNS changes can take time to propagate; try again later.'), 'info')
      }
      await fetchDomainVerification()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.domains.verification.checkFailed', 'Failed to check the DNS record'), { onRefresh: fetchDomainVerification })
      await fetchDomainVerification()
    } finally {
      setDomainBusy(null)
    }
  }

  const handleSave = async () => {
    if (isSaving || !config) return
    if (draft.conflict) return showDraftConflict()
    const needsSecretReentry = requiresClientSecretReentry({
      hasStoredSecret: config.hasClientSecret,
      currentIssuer: config.issuer,
      currentClientId: config.clientId,
      nextIssuer: issuer,
      nextClientId: clientId,
    })
    const trimmedSecret = newClientSecret.trim()
    if (needsSecretReentry && trimmedSecret.length === 0) {
      setSaveError(
        t(
          'sso.errors.clientSecretRequiredOnIdentityChange',
          'Re-enter the client secret when changing the issuer URL or client ID.',
        ),
      )
      return
    }
    if (newClientSecret.length > 0 && trimmedSecret.length === 0) {
      setSaveError(t('sso.errors.clientSecretEmpty', 'Client secret cannot be blank.'))
      return
    }
    setIsSaving(true)
    setSaveError(null)
    try {
      const payload: Record<string, unknown> = {
        name,
        issuer,
        clientId,
        jitEnabled,
        autoLinkByEmail,
        mfaAssuranceAcrValues: splitAssuranceValues(mfaAcrInput),
        mfaAssuranceAmrValues: splitAssuranceValues(mfaAmrInput),
      }
      if (trimmedSecret.length > 0) payload.clientSecret = newClientSecret

      await runConfigMutation(
        () => apiCallOrThrow<SsoConfigDetail>(
          `/api/sso/config/${configId}`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          },
          { errorMessage: t('sso.admin.error.saveFailed', 'Failed to save SSO configuration') },
        ),
        payload,
      )
      dismissRecordConflict()
      flash(t('sso.admin.saved', 'SSO configuration saved'), 'success')
      await fetchConfig()
    } catch (err) {
      setSaveError(surfaceSsoAdminError(err, t, t('sso.admin.error.saveFailed', 'Failed to save SSO configuration'), { onRefresh: fetchConfig }))
    } finally {
      setIsSaving(false)
    }
  }

  const handleToggleActivation = async () => {
    if (!config || isActivating) return
    setActivationError(null)
    setIsActivating(true)
    try {
      await runConfigMutation(
        () => apiCallOrThrow(
          `/api/sso/config/${configId}/activate`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ active: !config.isActive }),
          },
          { errorMessage: t('sso.admin.error.activationFailed', 'Failed to update activation status') },
        ),
        { active: !config.isActive },
      )
      dismissRecordConflict()
      flash(
        config.isActive
          ? t('sso.admin.deactivated', 'SSO configuration deactivated')
          : t('sso.admin.activated', 'SSO configuration activated'),
        'success',
      )
      setShowActivationBanner(false)
      await refreshConfig()
    } catch (err) {
      const message = err instanceof Error ? err.message : ''
      const isNoDomains = message.toLowerCase().includes('no allowed domains')
      if (isNoDomains) {
        const noDomainsMessage = t('sso.admin.error.noDomainsForActivation', 'Add at least one allowed email domain before activating')
        flash(noDomainsMessage, 'error')
        setActivationError(noDomainsMessage)
        setActiveTab('domains')
      } else {
        setActivationError(surfaceSsoAdminError(err, t, t('sso.admin.error.activationFailed', 'Failed to update activation status'), { onRefresh: fetchConfig }))
      }
    } finally {
      setIsActivating(false)
    }
  }

  const handleTestConnection = async () => {
    try {
      const call = await runMutationWithContext(
        () => apiCallOrThrow<{ ok: boolean; error?: string }>(
          `/api/sso/config/${configId}/test`,
          { method: 'POST' },
          { errorMessage: t('sso.admin.error.testFailed', 'Connection test failed') },
        ),
      )
      if (call.result?.ok) {
        flash(t('sso.admin.test.success', 'Discovery successful — issuer is reachable'), 'success')
      } else {
        flash(call.result?.error || t('sso.admin.test.failed', 'Discovery failed'), 'error')
      }
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.error.testFailed', 'Connection test failed'))
    }
  }

  const handleDelete = async () => {
    if (!config || isDeleting) return
    if (config.isActive) {
      flash(t('sso.admin.error.deleteActive', 'Cannot delete an active SSO configuration — deactivate it first'), 'error')
      return
    }
    const confirmed = await confirm({
      title: t('sso.admin.delete.title', 'Delete SSO Configuration'),
      text: t('sso.admin.delete.confirm', 'Are you sure? This will remove the SSO configuration.'),
      confirmText: t('common.delete', 'Delete'),
      variant: 'destructive',
    })
    if (!confirmed) return

    setIsDeleting(true)
    try {
      await runConfigMutation(
        () => apiCallOrThrow(`/api/sso/config/${configId}`, { method: 'DELETE' }, {
          errorMessage: t('sso.admin.error.deleteFailed', 'Failed to delete SSO configuration'),
        }),
        { id: configId },
      )
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.error.deleteFailed', 'Failed to delete SSO configuration'), { onRefresh: fetchConfig })
      return
    } finally {
      setIsDeleting(false)
    }
    dismissRecordConflict()
    flash(t('sso.admin.delete.success', 'SSO configuration deleted'), 'success')
    router.push('/backend/sso')
  }

  const handleAddDomain = async () => {
    if (isMutatingDomains) return
    const normalized = domainInput.trim().toLowerCase()
    if (!normalized) return

    const domainRegex = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
    if (!domainRegex.test(normalized) || !normalized.includes('.')) {
      setDomainError(t('sso.admin.wizard.domain.invalid', 'Invalid domain format'))
      return
    }

    setIsMutatingDomains(true)
    try {
      await runConfigMutation(
        () => apiCallOrThrow(
          `/api/sso/config/${configId}/domains`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ domain: normalized }),
          },
          { errorMessage: t('sso.admin.error.domainAddFailed', 'Failed to add domain') },
        ),
        { domain: normalized },
      )
      dismissRecordConflict()
      setDomainInput('')
      setDomainError('')
      await handleIssueChallenge(normalized)
      await refreshConfig()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.error.domainAddFailed', 'Failed to add domain'), { onRefresh: fetchConfig })
    } finally {
      setIsMutatingDomains(false)
    }
  }

  const handleRemoveDomain = async (domain: string) => {
    if (isMutatingDomains) return
    const confirmed = await confirm({
      title: t('sso.admin.domains.remove.title', 'Remove domain'),
      text: t('sso.admin.domains.remove.confirm', 'Users with this email domain will no longer be routed to this identity provider, and its ownership proof is released. Re-adding the domain requires a new DNS verification.'),
      confirmText: t('common.remove', 'Remove'),
      variant: 'destructive',
    })
    if (!confirmed) return
    setIsMutatingDomains(true)
    try {
      await runConfigMutation(
        () => apiCallOrThrow(
          `/api/sso/config/${configId}/domains?domain=${encodeURIComponent(domain)}`,
          { method: 'DELETE' },
          { errorMessage: t('sso.admin.error.domainRemoveFailed', 'Failed to remove domain') },
        ),
        { domain },
      )
      dismissRecordConflict()
      await refreshConfig()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.error.domainRemoveFailed', 'Failed to remove domain'), { onRefresh: fetchConfig })
    } finally {
      setIsMutatingDomains(false)
    }
  }

  if (isLoading) return <Page><PageBody><LoadingMessage label={t('common.loading', 'Loading...')} /></PageBody></Page>
  if (isNotFound) {
    return (
      <Page>
        <PageBody>
          <RecordNotFoundState
            label={t('sso.admin.error.notFound', 'SSO configuration not found.')}
            backHref="/backend/sso"
            backLabel={t('sso.admin.backToList', 'Back to SSO configurations')}
          />
        </PageBody>
      </Page>
    )
  }
  if (error || !config) return <Page><PageBody><ErrorMessage label={error ?? t('sso.admin.error.loadFailed', 'Failed to load SSO configuration')} /></PageBody></Page>

  const tabs: { id: Tab; label: string }[] = [
    { id: 'general', label: t('sso.admin.tab.general', 'General') },
    { id: 'domains', label: t('sso.admin.tab.domains', 'Domains') },
    { id: 'roles', label: t('sso.admin.tab.roles', 'Role Mappings') },
    { id: 'scim', label: t('sso.admin.tab.scim', 'Provisioning') },
    { id: 'activity', label: t('sso.admin.tab.activity', 'Activity') },
  ]

  const requiresSecretReentry = requiresClientSecretReentry({
    hasStoredSecret: config.hasClientSecret,
    currentIssuer: config.issuer,
    currentClientId: config.clientId,
    nextIssuer: issuer,
    nextClientId: clientId,
  })
  const showSecretInput = !config.hasClientSecret || showSecretField || requiresSecretReentry

  const isGeneralDirty = name !== (config.name ?? '')
    || issuer !== (config.issuer ?? '')
    || clientId !== (config.clientId ?? '')
    || jitEnabled !== config.jitEnabled
    || autoLinkByEmail !== config.autoLinkByEmail
    || joinAssuranceValues(splitAssuranceValues(mfaAcrInput)) !== joinAssuranceValues(config.mfaAssuranceAcrValues)
    || joinAssuranceValues(splitAssuranceValues(mfaAmrInput)) !== joinAssuranceValues(config.mfaAssuranceAmrValues)
    || newClientSecret.length > 0

  const statusBadge = (
    <span className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium ${config.isActive ? 'bg-status-success-bg text-status-success-text' : 'bg-status-neutral-bg text-status-neutral-text'}`}>
      {config.isActive ? t('sso.admin.status.active', 'Active') : t('sso.admin.status.inactive', 'Inactive')}
    </span>
  )

  return (
    <Page>
      <PageBody>
        <div className="flex flex-col gap-6 max-w-3xl">
          {/* Activation banner after creation */}
          {showActivationBanner && !config.isActive && (
            <div className="rounded-lg border border-status-info-border bg-status-info-bg p-4">
              <p className="text-sm font-medium text-status-info-text mb-3">
                {t('sso.admin.banner.created', 'Your SSO configuration has been created. Would you like to activate it now?')}
              </p>
              {activationError && (
                <p className="text-sm text-destructive mb-3">{activationError}</p>
              )}
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={handleToggleActivation} disabled={isActivating}>
                  {isActivating
                    ? t('common.activating', 'Activating...')
                    : t('sso.admin.banner.activateNow', 'Activate Now')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setShowActivationBanner(false)}>
                  {t('sso.admin.banner.notYet', 'Not Yet')}
                </Button>
              </div>
            </div>
          )}

          <FormHeader
            mode="detail"
            backHref="/backend/sso"
            backLabel={t('sso.admin.detail.backToList', 'Back to SSO')}
            title={config.name || config.issuer || t('sso.admin.detail.title', 'SSO Configuration')}
            statusBadge={statusBadge}
            actionsContent={
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={handleTestConnection}>
                  {t('sso.admin.action.test', 'Verify Discovery')}
                </Button>
                <Button
                  type="button"
                  variant={config.isActive ? 'outline' : 'default'}
                  size="sm"
                  onClick={handleToggleActivation}
                  disabled={isActivating}
                >
                  {config.isActive
                    ? t('sso.admin.action.deactivate', 'Deactivate')
                    : t('sso.admin.action.activate', 'Activate')}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={handleDelete} disabled={isDeleting} className="text-destructive">
                  {t('common.delete', 'Delete')}
                </Button>
              </div>
            }
          />

          {activationError && !(showActivationBanner && !config.isActive) && (
            <Alert
              status="error"
              data-testid="sso-activation-error"
              dismissible
              onDismiss={() => setActivationError(null)}
              dismissAriaLabel={t('common.dismiss', 'Dismiss')}
            >
              {activationError}
            </Alert>
          )}

          {/* Tabs */}
          <div className="flex gap-1 overflow-x-auto border-b">
            {tabs.map((tab) => (
              <Button
                key={tab.id}
                type="button"
                variant="ghost"
                size="sm"
                className={`h-auto shrink-0 whitespace-nowrap rounded-none border-b-2 px-4 py-2 hover:bg-transparent ${
                  activeTab === tab.id
                    ? 'border-accent-indigo text-foreground'
                    : 'border-transparent text-muted-foreground'
                }`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </Button>
            ))}
          </div>

          {/* Tab content */}
          {activeTab === 'general' && (
            <div className="rounded-lg border bg-card p-4">
              <h2 className="mb-4 text-sm font-semibold uppercase text-muted-foreground">
                {t('sso.admin.section.oidcSettings', 'OIDC Settings')}
              </h2>
              <div className="space-y-4">
                <div>
                  <label htmlFor="sso-config-name" className="block text-sm font-medium mb-1">{t('sso.admin.field.name', 'Configuration Name')}</label>
                  <input
                    id="sso-config-name"
                    type="text"
                    className="w-full rounded-md border px-3 py-2 text-sm"
                    value={name}
                    onChange={(event) => editDraft({ name: event.target.value })}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('sso.admin.field.protocol', 'Protocol')}</label>
                  <input type="text" className="w-full rounded-md border px-3 py-2 text-sm bg-muted" value={config.protocol.toUpperCase()} disabled />
                </div>
                <div>
                  <label htmlFor="sso-config-issuer" className="block text-sm font-medium mb-1">{t('sso.admin.field.issuer', 'Issuer URL')}</label>
                  <input
                    id="sso-config-issuer"
                    type="url"
                    className="w-full rounded-md border px-3 py-2 text-sm"
                    value={issuer}
                    onChange={(event) => {
                      editDraft({ issuer: event.target.value })
                      setSaveError(null)
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="sso-config-client-id" className="block text-sm font-medium mb-1">{t('sso.admin.field.clientId', 'Client ID')}</label>
                  <input
                    id="sso-config-client-id"
                    type="text"
                    className="w-full rounded-md border px-3 py-2 text-sm"
                    value={clientId}
                    onChange={(event) => {
                      editDraft({ clientId: event.target.value })
                      setSaveError(null)
                    }}
                  />
                </div>
                <div>
                  <label htmlFor={showSecretInput ? 'sso-config-client-secret' : undefined} className="block text-sm font-medium mb-1">{t('sso.admin.field.clientSecret', 'Client Secret')}</label>
                  {!showSecretInput ? (
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-muted-foreground">{t('sso.admin.field.secretSet', 'Client secret is configured')}</span>
                      <Button type="button" variant="outline" size="sm" onClick={() => setShowSecretField(true)}>
                        {t('sso.admin.field.changeSecret', 'Change')}
                      </Button>
                    </div>
                  ) : (
                    <PasswordInput
                      id="sso-config-client-secret"
                      autoComplete="new-password"
                      value={newClientSecret}
                      onChange={(event) => {
                        editDraft({ newClientSecret: event.target.value })
                        setSaveError(null)
                      }}
                      required={requiresSecretReentry}
                      aria-invalid={Boolean(saveError) && newClientSecret.trim().length === 0 && (requiresSecretReentry || newClientSecret.length > 0)}
                      aria-describedby={requiresSecretReentry ? 'sso-client-secret-reentry-notice' : (config.hasClientSecret ? 'sso-client-secret-hint' : undefined)}
                      placeholder={requiresSecretReentry
                        ? t('sso.admin.field.secretReentryPlaceholder', 'Re-enter client secret to save issuer or client ID changes')
                        : config.hasClientSecret
                          ? t('sso.admin.field.secretPlaceholder', 'Enter new secret to replace existing')
                          : t('sso.admin.field.secretRequired', 'Enter client secret')}
                    />
                  )}
                  {requiresSecretReentry ? (
                    <Alert
                      id="sso-client-secret-reentry-notice"
                      status="warning"
                      style="lighter"
                      size="xs"
                      className="mt-2"
                      data-testid="sso-client-secret-reentry-notice"
                    >
                      {t('sso.admin.field.secretReentryNotice', 'Issuer URL or client ID changed — re-enter the client secret to save these changes.')}
                    </Alert>
                  ) : config.hasClientSecret ? (
                    <p
                      id="sso-client-secret-hint"
                      data-testid="sso-client-secret-hint"
                      className="mt-1 text-xs text-muted-foreground"
                    >
                      {t('sso.admin.field.secretReentryHint', 'Changing the issuer URL or client ID requires re-entering the client secret.')}
                    </p>
                  ) : null}
                </div>
                <div className="space-y-3 pt-2">
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={jitEnabled}
                      onChange={(event) => editDraft({ jitEnabled: event.target.checked })}
                      disabled={config.hasActiveScimTokens}
                      className="accent-primary"
                    />
                    <div>
                      <span className="text-sm font-medium">{t('sso.admin.field.jitEnabled', 'Just-in-Time Provisioning')}</span>
                      <span className="text-xs text-muted-foreground ml-2">
                        {config.hasActiveScimTokens
                          ? t('sso.admin.field.jitDisabledByScim', 'Unavailable — SCIM directory sync is active. Revoke SCIM tokens to enable JIT.')
                          : t('sso.admin.field.jitEnabledDesc', 'Automatically create user accounts on first SSO login')}
                      </span>
                    </div>
                  </label>
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={autoLinkByEmail}
                      onChange={(event) => editDraft({ autoLinkByEmail: event.target.checked })}
                      className="accent-primary"
                    />
                    <div>
                      <span className="text-sm font-medium">{t('sso.admin.field.autoLinkByEmail', 'Auto-link by Email')}</span>
                      <span className="text-xs text-muted-foreground ml-2">
                        {t('sso.admin.field.autoLinkByEmailDesc', 'Automatically link existing users by matching email address')}
                      </span>
                    </div>
                  </label>
                </div>
                <div className="space-y-3 pt-2" data-testid="sso-mfa-assurance">
                  <div>
                    <h3 className="text-sm font-medium">{t('sso.admin.field.mfaAssurance', 'Accepted IdP MFA assurance')}</h3>
                    <p className="text-xs text-muted-foreground">
                      {t('sso.admin.field.mfaAssuranceDesc', 'Users enrolled in local MFA complete the local challenge after SSO unless the identity provider proves MFA with the values below. Leave both empty to always require the local challenge.')}
                    </p>
                  </div>
                  <div>
                    <label htmlFor="sso-mfa-acr" className="block text-sm font-medium mb-1">{t('sso.admin.field.mfaAssuranceAcr', 'Accepted ACR values')}</label>
                    <input
                      id="sso-mfa-acr"
                      type="text"
                      className="w-full rounded-md border px-3 py-2 text-sm"
                      value={mfaAcrInput}
                      onChange={(event) => editDraft({ mfaAcrInput: event.target.value })}
                      placeholder={t('sso.admin.field.mfaAssuranceAcrPlaceholder', 'e.g. urn:example:mfa (comma separated)')}
                    />
                  </div>
                  <div>
                    <label htmlFor="sso-mfa-amr" className="block text-sm font-medium mb-1">{t('sso.admin.field.mfaAssuranceAmr', 'Required AMR values')}</label>
                    <input
                      id="sso-mfa-amr"
                      type="text"
                      className="w-full rounded-md border px-3 py-2 text-sm"
                      value={mfaAmrInput}
                      onChange={(event) => editDraft({ mfaAmrInput: event.target.value })}
                      placeholder={t('sso.admin.field.mfaAssuranceAmrPlaceholder', 'e.g. mfa (comma separated, all must be present)')}
                    />
                  </div>
                </div>
                {saveError && (
                  <p role="alert" data-testid="sso-general-save-error" className="text-sm text-destructive">{saveError}</p>
                )}
                <div className="flex items-center gap-3 pt-4">
                  <Button onClick={handleSave} disabled={isSaving}>
                    {isSaving ? t('common.saving', 'Saving...') : t('common.save', 'Save')}
                  </Button>
                  {isGeneralDirty && (
                    <span data-testid="sso-general-unsaved" className="text-sm text-muted-foreground">
                      {t('sso.admin.unsavedChanges', 'Unsaved changes')}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'domains' && (
            <div className="rounded-lg border bg-card p-4">
              <h2 className="mb-4 text-sm font-semibold uppercase text-muted-foreground">
                {t('sso.admin.section.allowedDomains', 'Allowed Domains')}
              </h2>
              <p className="text-sm text-muted-foreground mb-4">
                {t('sso.admin.wizard.domains.description', 'Users with email addresses matching these domains will be redirected to your SSO provider.')}
              </p>
              <div className="flex items-center gap-2 mb-4">
                <input
                  type="text"
                  className="flex-1 rounded-md border px-3 py-2 text-sm"
                  placeholder={t('sso.admin.wizard.domains.placeholder', 'example.com')}
                  value={domainInput}
                  onChange={(e) => { setDomainInput(e.target.value); setDomainError('') }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddDomain() } }}
                />
                <Button type="button" variant="outline" onClick={handleAddDomain} disabled={isMutatingDomains}>
                  {t('common.add', 'Add')}
                </Button>
              </div>
              {domainError && <p className="text-sm text-destructive mb-2">{domainError}</p>}
              {domainVerification && !domainVerification.ownershipEnforced && (
                <Alert status="warning" className="mb-4" data-testid="sso-domain-enforcement-off">
                  {t('sso.admin.domains.verification.enforcementOff', 'Domain ownership enforcement is disabled on this deployment. Verify every domain now so routing keeps working when enforcement is restored.')}
                </Alert>
              )}
              {config.allowedDomains.length > 0 ? (
                <div className="space-y-2">
                  {config.allowedDomains.map((domain) => {
                    const row = domainVerification?.verification.find((entry) => entry.domain === domain.toLowerCase()) ?? null
                    const status: DomainProofStatus = row?.status ?? 'unverified'
                    const isBusy = domainBusy === domain.toLowerCase()
                    return (
                      <div key={domain} className="space-y-3 p-3 border rounded-md" data-testid={`sso-domain-row-${domain}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <code className="text-sm font-mono">{domain}</code>
                            <DomainStatusBadge status={status} t={t} />
                          </div>
                          <div className="flex items-center gap-2">
                            {status !== 'verified' && (
                              <Button type="button" variant="outline" size="sm" disabled={isBusy} onClick={() => handleIssueChallenge(domain.toLowerCase())}>
                                {row?.challengeVersion
                                  ? t('sso.admin.domains.verification.rotate', 'New record')
                                  : t('sso.admin.domains.verification.start', 'Verify domain')}
                              </Button>
                            )}
                            {row && (status === 'pending') && (
                              <Button type="button" size="sm" disabled={isBusy} onClick={() => handleVerifyDomain(row)}>
                                {isBusy
                                  ? t('sso.admin.domains.verification.checking', 'Checking...')
                                  : t('sso.admin.domains.verification.check', 'Check DNS')}
                              </Button>
                            )}
                            <Button type="button" variant="ghost" size="sm" disabled={isMutatingDomains} onClick={() => handleRemoveDomain(domain)}>
                              {t('common.remove', 'Remove')}
                            </Button>
                          </div>
                        </div>
                        {row && row.recordValue && status !== 'verified' && (
                          <div className="space-y-1 rounded-md bg-muted p-3 text-xs">
                            <p className="text-muted-foreground">
                              {t('sso.admin.domains.verification.instructions', 'Publish this TXT record at your DNS provider, then select Check DNS.')}
                            </p>
                            <p>
                              <span className="font-medium">{t('sso.admin.domains.verification.recordName', 'Name')}: </span>
                              <code className="font-mono break-all">{row.recordName}</code>
                            </p>
                            <p>
                              <span className="font-medium">{t('sso.admin.domains.verification.recordValue', 'Value')}: </span>
                              <code className="font-mono break-all">{row.recordValue}</code>
                            </p>
                            {row.challengeExpiresAt && (
                              <p className="text-muted-foreground">
                                {t('sso.admin.domains.verification.expiresAt', 'Record valid until')}: {formatDisplayDateTime(row.challengeExpiresAt, locale, dateLocaleSettings) ?? '—'}
                              </p>
                            )}
                            {row.lastCheckResult && row.lastCheckResult !== 'verified' && (
                              <p className="text-status-warning-text" role="status">
                                {domainCheckMessage(row.lastCheckResult, t)}
                              </p>
                            )}
                          </div>
                        )}
                        {row && status === 'verified' && row.verifiedAt && (
                          <p className="text-xs text-muted-foreground">
                            {t('sso.admin.domains.verification.verifiedAt', 'Ownership verified')}: {formatDisplayDateTime(row.verifiedAt, locale, dateLocaleSettings) ?? '—'}
                          </p>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground py-4 text-center">
                  {t('sso.admin.domains.empty', 'No domains configured. Add at least one domain before activating SSO.')}
                </p>
              )}
            </div>
          )}

          {activeTab === 'roles' && config && (
            <div className="rounded-lg border bg-card p-4">
              <RoleMappingsTab
                configId={configId}
                appRoleMappings={config.appRoleMappings ?? {}}
                onSaved={refreshConfig}
                runConfigMutation={runConfigMutation}
              />
            </div>
          )}

          {activeTab === 'scim' && (
            <div className="rounded-lg border bg-card p-4">
              <ScimProvisioningTab configId={configId} jitEnabled={config.jitEnabled} issuer={config.issuer ?? undefined} onProvisioningChange={refreshConfig} runMutationWithContext={runMutationWithContext} />
            </div>
          )}

          {activeTab === 'activity' && (
            <div className="rounded-lg border bg-card p-4">
              <SsoActivityTab configId={configId} />
            </div>
          )}
        </div>
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}

const ROLE_OPTIONS_PAGE_SIZE = 100
const ROLE_OPTIONS_MAX_PAGES = 20

function RoleMappingsTab({
  configId,
  appRoleMappings,
  onSaved,
  runConfigMutation,
}: {
  configId: string
  appRoleMappings: Record<string, string>
  onSaved: () => Promise<void>
  runConfigMutation: <T>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => Promise<T>
}) {
  const t = useT()
  const [mappings, setMappings] = React.useState<Record<string, string>>(appRoleMappings)
  const [idpRoleInput, setIdpRoleInput] = React.useState('')
  const [localRoleInput, setLocalRoleInput] = React.useState('')
  const [roleOptions, setRoleOptions] = React.useState<{ value: string; label: string }[]>([])
  const [isSaving, setIsSaving] = React.useState(false)
  const [inputError, setInputError] = React.useState('')
  const [saveError, setSaveError] = React.useState<string | null>(null)

  React.useEffect(() => {
    setMappings(appRoleMappings)
    setSaveError(null)
  }, [appRoleMappings])

  const isDirty = !areRoleMappingsEqual(mappings, appRoleMappings)

  React.useEffect(() => {
    const loadRoles = async () => {
      const items: Array<{ id?: string | null; name?: string | null }> = []
      let totalPages = 1
      for (let page = 1; page <= Math.min(totalPages, ROLE_OPTIONS_MAX_PAGES); page += 1) {
        const call = await apiCall<{ items?: Array<{ id?: string | null; name?: string | null }>; totalPages?: number }>(
          `/api/auth/roles?page=${page}&pageSize=${ROLE_OPTIONS_PAGE_SIZE}`,
          undefined,
          { fallback: { items: [] } },
        )
        if (!call.ok || !Array.isArray(call.result?.items)) {
          if (page === 1) return
          break
        }
        items.push(...call.result.items)
        if (typeof call.result.totalPages === 'number' && call.result.totalPages > 0) totalPages = call.result.totalPages
      }
      const seen = new Set<string>()
      const options = items
        .map((item) => {
          const name = typeof item?.name === 'string' ? item.name.trim() : ''
          if (!name || name === 'superadmin' || seen.has(name)) return null
          seen.add(name)
          return { value: name, label: name }
        })
        .filter((opt): opt is { value: string; label: string } => !!opt)
      setRoleOptions(options)
    }
    loadRoles()
  }, [])

  const handleAdd = () => {
    const trimmed = idpRoleInput.trim()
    if (!trimmed) {
      setInputError(t('sso.admin.roles.error.emptyIdpRole', 'IdP role name is required'))
      return
    }
    if (!localRoleInput) {
      setInputError(t('sso.admin.roles.error.emptyLocalRole', 'Select a local role'))
      return
    }
    if (mappings[trimmed]) {
      setInputError(t('sso.admin.roles.error.duplicate', 'This IdP role is already mapped'))
      return
    }
    setMappings({ ...mappings, [trimmed]: localRoleInput })
    setIdpRoleInput('')
    setLocalRoleInput('')
    setInputError('')
    setSaveError(null)
  }

  const handleRemove = (idpRole: string) => {
    const updated = { ...mappings }
    delete updated[idpRole]
    setMappings(updated)
    setSaveError(null)
  }

  const handleSave = async () => {
    if (isSaving) return
    setIsSaving(true)
    setSaveError(null)
    try {
      await runConfigMutation(
        () => apiCallOrThrow(
          `/api/sso/config/${configId}`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ appRoleMappings: mappings }),
          },
          { errorMessage: t('sso.admin.roles.error.saveFailed', 'Failed to save role mappings') },
        ),
        { appRoleMappings: mappings },
      )
      dismissRecordConflict()
      flash(t('sso.admin.roles.saved', 'Role mappings saved'), 'success')
      await onSaved()
    } catch (err) {
      setSaveError(surfaceSsoAdminError(err, t, t('sso.admin.roles.error.saveFailed', 'Failed to save role mappings'), { onRefresh: onSaved }))
    } finally {
      setIsSaving(false)
    }
  }

  const mappingEntries = Object.entries(mappings)

  return (
    <div>
      <p className="text-sm text-muted-foreground mb-4">
        {t('sso.admin.roles.description', 'Map IdP app role names to local roles. Only explicitly mapped IdP roles grant local roles; on each SSO login, SSO-sourced roles are synced while manually-assigned roles are preserved.')}
      </p>
      <div className="flex items-end gap-2 mb-4">
        <div className="flex-1">
          <label className="block text-xs font-medium mb-1">{t('sso.admin.roles.idpRole', 'IdP Role Name')}</label>
          <input
            type="text"
            className="w-full rounded-md border px-3 py-2 text-sm"
            placeholder={t('sso.admin.roles.idpRolePlaceholder', 'e.g. OpenMercato.Admin')}
            value={idpRoleInput}
            onChange={(e) => { setIdpRoleInput(e.target.value); setInputError('') }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAdd() } }}
          />
        </div>
        <div className="flex-1">
          <label className="block text-xs font-medium mb-1">{t('sso.admin.roles.localRole', 'Local Role')}</label>
          <select
            className="w-full rounded-md border px-3 py-2 text-sm bg-background"
            value={localRoleInput}
            onChange={(e) => { setLocalRoleInput(e.target.value); setInputError('') }}
          >
            <option value="" disabled>{t('sso.admin.roles.error.emptyLocalRole', 'Select a local role')}</option>
            {roleOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>
        <Button variant="outline" onClick={handleAdd}>
          {t('common.add', 'Add')}
        </Button>
      </div>
      {inputError && <p className="text-sm text-destructive mb-2">{inputError}</p>}

      {mappingEntries.length > 0 ? (
        <div className="space-y-2 mb-4">
          {mappingEntries.map(([idpRole, localRole]) => (
            <div key={idpRole} className="flex items-center justify-between p-3 border rounded-md">
              <div className="flex items-center gap-2">
                <code className="text-sm font-mono">{idpRole}</code>
                <span className="text-muted-foreground text-sm">&rarr;</span>
                <span className="text-sm font-medium">{localRole}</span>
              </div>
              <Button variant="ghost" size="sm" onClick={() => handleRemove(idpRole)}>
                {t('common.remove', 'Remove')}
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground py-4 text-center mb-4">
          {t('sso.admin.roles.empty', 'No role mappings configured. Users will not receive SSO-sourced roles until an IdP role is explicitly mapped to a local role.')}
        </p>
      )}

      {saveError && (
        <p role="alert" data-testid="sso-role-mappings-save-error" className="text-sm text-destructive mb-2">{saveError}</p>
      )}
      <div className="flex items-center gap-3">
        <Button onClick={handleSave} disabled={isSaving}>
          {isSaving ? t('common.saving', 'Saving...') : t('common.save', 'Save')}
        </Button>
        {isDirty && (
          <span data-testid="sso-role-mappings-unsaved" className="text-sm text-muted-foreground">
            {t('sso.admin.unsavedChanges', 'Unsaved changes')}
          </span>
        )}
      </div>
    </div>
  )
}

function areRoleMappingsEqual(left: Record<string, string>, right: Record<string, string>): boolean {
  const leftEntries = Object.entries(left)
  if (leftEntries.length !== Object.keys(right).length) return false
  return leftEntries.every(([idpRole, localRole]) => right[idpRole] === localRole)
}

interface ScimTokenRow {
  id: string
  ssoConfigId: string
  name: string
  tokenPrefix: string
  isActive: boolean
  createdAt: string
}

interface ScimLogRow {
  id: string
  operation: string
  resourceType: string
  resourceId: string | null
  scimExternalId: string | null
  responseStatus: number
  errorMessage: string | null
  createdAt: string
}

const googleIssuerHost = 'accounts.google.com'

function isGoogleIssuer(issuer?: string): boolean {
  if (!issuer) return false

  const normalizedIssuer = issuer.trim()
  if (!normalizedIssuer) return false

  try {
    return new URL(normalizedIssuer).hostname.toLowerCase() === googleIssuerHost
  } catch {
    return normalizedIssuer.toLowerCase() === googleIssuerHost
  }
}

function ScimProvisioningTab({ configId, jitEnabled, issuer, onProvisioningChange, runMutationWithContext }: { configId: string; jitEnabled: boolean; issuer?: string; onProvisioningChange: () => void; runMutationWithContext: <T>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>) => Promise<T> }) {
  const isGoogleProvider = isGoogleIssuer(issuer)
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [tokens, setTokens] = React.useState<ScimTokenRow[]>([])
  const [logs, setLogs] = React.useState<ScimLogRow[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [showCreateForm, setShowCreateForm] = React.useState(false)
  const [tokenName, setTokenName] = React.useState('')
  const [isCreating, setIsCreating] = React.useState(false)
  const [newlyCreatedToken, setNewlyCreatedToken] = React.useState<string | null>(null)

  const fetchData = React.useCallback(async () => {
    setIsLoading(true)
    const [tokensCall, logsCall] = await Promise.all([
      apiCall<{ items: ScimTokenRow[] }>(`/api/sso/scim/tokens?ssoConfigId=${configId}`),
      apiCall<{ items: ScimLogRow[] }>(`/api/sso/scim/logs?ssoConfigId=${configId}`),
    ])
    if (tokensCall.ok && tokensCall.result) setTokens(tokensCall.result.items)
    if (logsCall.ok && logsCall.result) setLogs(logsCall.result.items)
    setIsLoading(false)
  }, [configId])

  React.useEffect(() => { fetchData() }, [fetchData])

  const handleCreateToken = async () => {
    if (!tokenName.trim()) return
    setIsCreating(true)
    try {
      const result = await runMutationWithContext(
        () => apiCallOrThrow<{ id: string; token: string; prefix: string; name: string }>(
          '/api/sso/scim/tokens',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ssoConfigId: configId, name: tokenName.trim() }),
          },
          { errorMessage: t('sso.admin.scim.error.createFailed', 'Failed to create SCIM token') },
        ),
        { ssoConfigId: configId, name: tokenName.trim() },
      )
      if (result.result) {
        setNewlyCreatedToken(result.result.token)
        setShowCreateForm(false)
        setTokenName('')
        fetchData()
        onProvisioningChange()
      }
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.scim.error.createFailed', 'Failed to create SCIM token'), { onRefresh: fetchData })
    } finally {
      setIsCreating(false)
    }
  }

  const handleRevokeToken = async (tokenId: string) => {
    const confirmed = await confirm({
      title: t('sso.admin.scim.revoke.title', 'Revoke Token'),
      text: t('sso.admin.scim.revoke.confirm', 'Are you sure? This token will no longer authenticate SCIM requests.'),
      confirmText: t('sso.admin.scim.revoke.action', 'Revoke'),
      variant: 'destructive',
    })
    if (!confirmed) return

    try {
      await runMutationWithContext(
        () => apiCallOrThrow(`/api/sso/scim/tokens/${tokenId}`, { method: 'DELETE' }, {
          errorMessage: t('sso.admin.scim.error.revokeFailed', 'Failed to revoke token'),
        }),
        { tokenId },
      )
      flash(t('sso.admin.scim.revoked', 'Token revoked'), 'success')
      fetchData()
      onProvisioningChange()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.scim.error.revokeFailed', 'Failed to revoke token'), { onRefresh: fetchData })
    }
  }

  const handleCopyEndpoint = () => {
    const url = `${window.location.origin}/api/sso/scim/v2`
    navigator.clipboard.writeText(url).then(() => {
      flash(t('sso.admin.scim.endpointCopied', 'SCIM endpoint URL copied'), 'success')
    })
  }

  const handleCopyToken = () => {
    if (!newlyCreatedToken) return
    navigator.clipboard.writeText(newlyCreatedToken).then(() => {
      flash(t('sso.admin.scim.tokenCopied', 'Token copied to clipboard'), 'success')
    })
  }

  if (isLoading) return <LoadingMessage label={t('common.loading', 'Loading...')} />

  return (
    <div className="space-y-6">
      {/* Google provider banner — SCIM not supported */}
      {isGoogleProvider && (
        <div className="rounded-lg border border-status-info-border bg-status-info-bg p-4">
          <p className="text-sm text-status-info-text">
            {t('sso.admin.scim.googleNotSupported', 'Google Workspace does not support SCIM provisioning. Users are provisioned via Just-In-Time (JIT) on first login.')}
          </p>
        </div>
      )}

      {/* JIT active banner */}
      {!isGoogleProvider && jitEnabled && (
        <div className="rounded-lg border border-status-warning-border bg-status-warning-bg p-4">
          <p className="text-sm text-status-warning-text">
            {t('sso.admin.scim.jitActiveWarning', 'SCIM provisioning is unavailable while JIT provisioning is enabled. Disable JIT in the General tab to configure SCIM.')}
          </p>
        </div>
      )}

      {isGoogleProvider ? null : <>
      {/* SCIM Endpoint URL */}
      <div>
        <h3 className="text-sm font-medium mb-2">{t('sso.admin.scim.endpointUrl', 'SCIM Endpoint URL')}</h3>
        <div className="flex items-center gap-2">
          <code className="flex-1 rounded-md border bg-muted px-3 py-2 text-sm font-mono">
            {typeof window !== 'undefined' ? `${window.location.origin}/api/sso/scim/v2` : '/api/sso/scim/v2'}
          </code>
          <Button variant="outline" size="sm" onClick={handleCopyEndpoint}>
            {t('common.copy', 'Copy')}
          </Button>
        </div>
      </div>

      {/* Newly created token banner */}
      {newlyCreatedToken && (
        <div className="rounded-lg border border-status-warning-border bg-status-warning-bg p-4">
          <p className="text-sm font-medium text-status-warning-text mb-2">
            {t('sso.admin.scim.tokenCreated', 'Your SCIM token has been created. Copy it now — it will not be shown again.')}
          </p>
          <div className="flex items-center gap-2 mb-2">
            <code className="flex-1 rounded-md border bg-white px-3 py-2 text-xs font-mono break-all">
              {newlyCreatedToken}
            </code>
            <Button variant="outline" size="sm" onClick={handleCopyToken}>
              {t('common.copy', 'Copy')}
            </Button>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setNewlyCreatedToken(null)}>
            {t('common.dismiss', 'Dismiss')}
          </Button>
        </div>
      )}

      {/* Token management */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-medium">{t('sso.admin.scim.tokens', 'Bearer Tokens')}</h3>
          {!showCreateForm && (
            <Button variant="outline" size="sm" onClick={() => setShowCreateForm(true)} disabled={jitEnabled}>
              {t('sso.admin.scim.generateToken', 'Generate Token')}
            </Button>
          )}
        </div>

        {showCreateForm && (
          <div className="flex items-center gap-2 mb-4">
            <input
              type="text"
              className="flex-1 rounded-md border px-3 py-2 text-sm"
              placeholder={t('sso.admin.scim.tokenNamePlaceholder', 'Token name (e.g., Entra ID Production)')}
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleCreateToken() } }}
              autoFocus
            />
            <Button size="sm" onClick={handleCreateToken} disabled={isCreating || !tokenName.trim()}>
              {isCreating ? t('common.creating', 'Creating...') : t('common.create', 'Create')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => { setShowCreateForm(false); setTokenName('') }}>
              {t('common.cancel', 'Cancel')}
            </Button>
          </div>
        )}

        {tokens.length === 0 ? (
          <div className="text-center py-8 border rounded-md">
            <p className="text-sm text-muted-foreground">
              {t('sso.admin.scim.noTokens', 'SCIM provisioning is not configured. Generate a bearer token to enable your identity provider to sync users automatically.')}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {tokens.map((token) => (
              <div key={token.id} className="flex items-center justify-between p-3 border rounded-md">
                <div className="flex items-center gap-3">
                  <div>
                    <span className="text-sm font-medium">{token.name}</span>
                    <span className="text-xs text-muted-foreground ml-2 font-mono">{token.tokenPrefix}...</span>
                  </div>
                  <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                    token.isActive ? 'bg-status-success-bg text-status-success-text' : 'bg-status-neutral-bg text-status-neutral-text'
                  }`}>
                    {token.isActive ? t('sso.admin.scim.tokenActive', 'Active') : t('sso.admin.scim.tokenRevoked', 'Revoked')}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    {formatDisplayDate(token.createdAt, locale, dateLocaleSettings) ?? '—'}
                  </span>
                  {token.isActive && (
                    <Button variant="ghost" size="sm" onClick={() => handleRevokeToken(token.id)} className="text-destructive">
                      {t('sso.admin.scim.revoke.action', 'Revoke')}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Provisioning log */}
      {logs.length > 0 && (
        <div>
          <h3 className="text-sm font-medium mb-3">{t('sso.admin.scim.recentActivity', 'Recent Provisioning Activity')}</h3>
          <div className="border rounded-md overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">{t('sso.admin.scim.log.time', 'Time')}</th>
                  <th className="text-left px-3 py-2 font-medium">{t('sso.admin.scim.log.operation', 'Operation')}</th>
                  <th className="text-left px-3 py-2 font-medium">{t('sso.admin.scim.log.resource', 'Resource')}</th>
                  <th className="text-left px-3 py-2 font-medium">{t('sso.admin.scim.log.status', 'Status')}</th>
                  <th className="text-left px-3 py-2 font-medium">{t('sso.admin.scim.log.error', 'Error')}</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => (
                  <tr key={log.id} className="border-t">
                    <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                      {formatDisplayDateTime(log.createdAt, locale, dateLocaleSettings) ?? '—'}
                    </td>
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium bg-muted">
                        {log.operation}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-xs">{log.resourceType}</td>
                    <td className="px-3 py-2">
                      <span className={`text-xs font-medium ${log.responseStatus < 300 ? 'text-status-success-text' : 'text-destructive'}`}>
                        {log.responseStatus}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground truncate max-w-[200px]">
                      {log.errorMessage || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      </>}

      {ConfirmDialogElement}
    </div>
  )
}

function SsoActivityTab({ configId }: { configId: string }) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const [identities, setIdentities] = React.useState<SsoIdentityRow[]>([])
  const [isLoading, setIsLoading] = React.useState(true)

  React.useEffect(() => {
    const load = async () => {
      setIsLoading(true)
      // For now, just show a placeholder — the identities list API is an M3 deliverable
      setIdentities([])
      setIsLoading(false)
    }
    load()
  }, [configId])

  if (isLoading) return <LoadingMessage label={t('common.loading', 'Loading...')} />

  if (identities.length === 0) {
    return (
      <div className="text-center py-8">
        <p className="text-sm text-muted-foreground">
          {t('sso.admin.activity.empty', 'No SSO login activity yet. Activity will appear here once users start logging in via SSO.')}
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {identities.map((identity) => (
        <div key={identity.id} className="flex items-center justify-between p-3 border rounded-md">
          <div>
            <span className="text-sm font-medium">{identity.idpEmail}</span>
            {identity.idpName && <span className="text-sm text-muted-foreground ml-2">({identity.idpName})</span>}
          </div>
          <span className="text-xs text-muted-foreground">
            {formatDisplayDateTime(identity.lastLoginAt, locale, dateLocaleSettings) ?? '—'}
          </span>
        </div>
      ))}
    </div>
  )
}
