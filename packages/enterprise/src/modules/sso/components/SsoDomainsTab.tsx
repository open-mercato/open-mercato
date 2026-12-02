'use client'

import React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { SsoDomainCheckOutcome, SsoDomainProofPublic, SsoDomainProofStatus } from '../lib/domain-proof'
import { surfaceSsoAdminError } from './surfaceSsoAdminError'

const DOMAIN_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

interface SsoDomainsTabProps {
  configId: string
  configUpdatedAt: string
  allowedDomains: string[]
  domainProofs: SsoDomainProofPublic[]
  isActive: boolean
  isSuperAdmin: boolean
  domainOwnershipVerificationDisabled: boolean
  onRefresh: () => void
  runMutationWithContext: <T>(
    operation: () => Promise<T>,
    mutationPayload?: Record<string, unknown>,
  ) => Promise<T>
}

interface ChallengeResponse {
  proof: SsoDomainProofPublic
  domainProofs: SsoDomainProofPublic[]
}

interface VerifyResponse {
  verified: boolean
  checkOutcome: SsoDomainCheckOutcome
  proof: SsoDomainProofPublic
  domainProofs: SsoDomainProofPublic[]
}

interface ReleaseResponse {
  released: boolean
  proof: SsoDomainProofPublic
  domainProofs: SsoDomainProofPublic[]
}

function getStatusBadgeClass(status: SsoDomainProofStatus): string {
  switch (status) {
    case 'verified':
      return 'bg-status-success-bg text-status-success-text'
    case 'pending':
    case 'expired':
      return 'bg-status-warning-bg text-status-warning-text'
    default:
      return 'bg-status-neutral-bg text-status-neutral-text'
  }
}

function formatDateLabel(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function SsoDomainsTab({
  configId,
  configUpdatedAt,
  allowedDomains,
  domainProofs,
  isActive,
  isSuperAdmin,
  domainOwnershipVerificationDisabled,
  onRefresh,
  runMutationWithContext,
}: SsoDomainsTabProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const panelHeadingRef = React.useRef<HTMLHeadingElement | null>(null)

  const [domainInput, setDomainInput] = React.useState('')
  const [domainError, setDomainError] = React.useState('')
  const [isAdding, setIsAdding] = React.useState(false)
  const [localDomains, setLocalDomains] = React.useState<string[]>(allowedDomains)
  const [localProofs, setLocalProofs] = React.useState<SsoDomainProofPublic[]>(domainProofs)
  const [selectedDomain, setSelectedDomain] = React.useState<string | null>(null)
  const [checkingDomain, setCheckingDomain] = React.useState<string | null>(null)
  const [issuingDomain, setIssuingDomain] = React.useState<string | null>(null)
  const [panelNotice, setPanelNotice] = React.useState<{ status: 'info' | 'warning' | 'error' | 'success'; message: string } | null>(null)
  const [releaseTarget, setReleaseTarget] = React.useState<SsoDomainProofPublic | null>(null)
  const [releaseReason, setReleaseReason] = React.useState('')
  const [releaseError, setReleaseError] = React.useState('')
  const [isReleasing, setIsReleasing] = React.useState(false)

  React.useEffect(() => {
    setLocalDomains(allowedDomains)
  }, [allowedDomains])

  React.useEffect(() => {
    setLocalProofs(domainProofs)
  }, [domainProofs])

  const proofByDomain = React.useMemo(() => {
    const map = new Map<string, SsoDomainProofPublic>()
    for (const proof of localProofs) {
      map.set(proof.domain.toLowerCase(), proof)
    }
    return map
  }, [localProofs])

  const normalizedDomains = React.useMemo(
    () => localDomains.map((domain) => domain.trim().toLowerCase()).filter(Boolean),
    [localDomains],
  )

  const verifiedCount = React.useMemo(
    () => normalizedDomains.filter((domain) => proofByDomain.get(domain)?.status === 'verified').length,
    [normalizedDomains, proofByDomain],
  )

  const selectedProof = selectedDomain ? proofByDomain.get(selectedDomain) ?? null : null

  React.useEffect(() => {
    if (selectedDomain && !normalizedDomains.includes(selectedDomain)) {
      setSelectedDomain(null)
      setPanelNotice(null)
    }
  }, [selectedDomain, normalizedDomains])

  const getStatusLabel = (status: SsoDomainProofStatus): string => {
    switch (status) {
      case 'verified':
        return t('sso.admin.domains.status.verified', 'Verified')
      case 'pending':
        return t('sso.admin.domains.status.pending', 'Verification pending')
      case 'expired':
        return t('sso.admin.domains.status.expired', 'Challenge expired')
      default:
        return t('sso.admin.domains.status.unverified', 'Unverified')
    }
  }

  const getCheckOutcomeMessage = (outcome: SsoDomainCheckOutcome): string => {
    switch (outcome) {
      case 'not_found':
        return t(
          'sso.admin.domains.check.notFound',
          'DNS record not found yet. Confirm the record details and retry. DNS changes can take time to appear.',
        )
      case 'mismatch':
        return t(
          'sso.admin.domains.check.mismatch',
          'A TXT record was found, but its value does not match the current challenge. Confirm the exact value and retry.',
        )
      case 'timeout':
        return t(
          'sso.admin.domains.check.timeout',
          'DNS lookup timed out. Check your DNS provider and retry.',
        )
      case 'response_too_large':
        return t(
          'sso.admin.domains.check.tooLarge',
          'The DNS TXT response was too large to verify. Remove unrelated TXT records on this verification host and retry.',
        )
      case 'expired':
        return t(
          'sso.admin.domains.check.expired',
          'This verification challenge has expired. Generate a new DNS challenge and publish the updated TXT record.',
        )
      case 'dns_error':
      default:
        return t(
          'sso.admin.domains.check.dnsError',
          'DNS lookup failed temporarily. Wait a moment and retry.',
        )
    }
  }

  const handleCopy = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value)
      flash(label, 'success')
    } catch {
      flash(t('sso.admin.domains.copyFailed', 'Unable to copy to clipboard'), 'error')
    }
  }

  const handleIssueChallenge = async (domain: string, proof?: SsoDomainProofPublic | null) => {
    setIssuingDomain(domain)
    setPanelNotice(null)
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...buildOptimisticLockHeader(proof?.updatedAt),
      }
      const call = await runMutationWithContext(
        () => apiCallOrThrow<ChallengeResponse>(
          `/api/sso/config/${configId}/domains/challenge`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ domain }),
          },
          { errorMessage: t('sso.admin.domains.error.challengeFailed', 'Failed to generate DNS verification challenge') },
        ),
        { domain },
      )
      if (call.result?.domainProofs) {
        setLocalProofs(call.result.domainProofs)
      }
      setSelectedDomain(domain)
      setPanelNotice({
        status: 'info',
        message: t(
          'sso.admin.domains.proof.publishInstruction',
          'Publish this TXT record in your DNS settings, then check the record here.',
        ),
      })
      onRefresh()
      window.setTimeout(() => panelHeadingRef.current?.focus(), 0)
    } catch (err) {
      surfaceSsoAdminError(
        err,
        t,
        t('sso.admin.domains.error.challengeFailed', 'Failed to generate DNS verification challenge'),
        { onRefresh },
      )
    } finally {
      setIssuingDomain(null)
    }
  }

  const handleAddDomain = async (event?: React.FormEvent) => {
    if (event) event.preventDefault()
    const normalized = domainInput.trim().toLowerCase()
    if (!normalized) {
      setDomainError(t('sso.admin.domains.error.empty', 'Enter an email domain such as example.com'))
      inputRef.current?.focus()
      return
    }

    if (!DOMAIN_REGEX.test(normalized) || !normalized.includes('.')) {
      setDomainError(t('sso.admin.wizard.domain.invalid', 'Invalid domain format'))
      inputRef.current?.focus()
      return
    }

    if (normalizedDomains.includes(normalized)) {
      setDomainError(t('sso.admin.wizard.domain.duplicate', 'Domain already added'))
      inputRef.current?.focus()
      return
    }

    setIsAdding(true)
    setDomainError('')
    try {
      const addCall = await runMutationWithContext(
        () => apiCallOrThrow<{ domains: string[]; domainProofs?: SsoDomainProofPublic[]; proof?: SsoDomainProofPublic | null }>(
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
      if (addCall.result?.domains) {
        setLocalDomains(addCall.result.domains)
      }
      if (addCall.result?.domainProofs) {
        setLocalProofs(addCall.result.domainProofs)
      }
      setDomainInput('')
      setDomainError('')

      const addedProof = addCall.result?.proof ?? null
      if (addedProof?.status !== 'verified') {
        try {
          const challengeCall = await runMutationWithContext(
            () => apiCallOrThrow<ChallengeResponse>(
              `/api/sso/config/${configId}/domains/challenge`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  ...buildOptimisticLockHeader(addedProof?.updatedAt),
                },
                body: JSON.stringify({ domain: normalized }),
              },
              { errorMessage: t('sso.admin.domains.error.challengeFailed', 'Failed to generate DNS verification challenge') },
            ),
            { domain: normalized },
          )
          if (challengeCall.result?.domainProofs) {
            setLocalProofs(challengeCall.result.domainProofs)
          }
          setSelectedDomain(normalized)
          setPanelNotice({
            status: 'info',
            message: t(
              'sso.admin.domains.proof.publishInstruction',
              'Publish this TXT record in your DNS settings, then check the record here.',
            ),
          })
        } catch (challengeErr) {
          surfaceSsoAdminError(
            challengeErr,
            t,
            t('sso.admin.domains.error.challengeFailed', 'Failed to generate DNS verification challenge'),
            { onRefresh },
          )
        }
      }
      onRefresh()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.error.domainAddFailed', 'Failed to add domain'), { onRefresh })
      inputRef.current?.focus()
    } finally {
      setIsAdding(false)
    }
  }

  const handleVerifyDomain = async (domain: string, proof?: SsoDomainProofPublic | null) => {
    setCheckingDomain(domain)
    setPanelNotice(null)
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...buildOptimisticLockHeader(proof?.updatedAt),
      }
      const call = await runMutationWithContext(
        () => apiCallOrThrow<VerifyResponse>(
          `/api/sso/config/${configId}/domains/verify`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ domain }),
          },
          { errorMessage: t('sso.admin.domains.error.verifyFailed', 'Failed to verify DNS record') },
        ),
        { domain },
      )
      if (call.result?.domainProofs) {
        setLocalProofs(call.result.domainProofs)
      }
      if (call.result?.verified) {
        flash(
          t('sso.admin.domains.verifiedSuccess', 'Domain ownership verified for {domain}', { domain }),
          'success',
        )
        setSelectedDomain(null)
        setPanelNotice(null)
      } else if (call.result) {
        setPanelNotice({
          status: 'warning',
          message: getCheckOutcomeMessage(call.result.checkOutcome),
        })
      }
      onRefresh()
    } catch (err) {
      const msg = surfaceSsoAdminError(
        err,
        t,
        t('sso.admin.domains.error.verifyFailed', 'Failed to verify DNS record'),
        { onRefresh },
      )
      if (msg) {
        setPanelNotice({ status: 'error', message: msg })
      }
    } finally {
      setCheckingDomain(null)
    }
  }

  const handleRemoveDomain = async (domain: string, proof?: SsoDomainProofPublic | null) => {
    if (proof?.status === 'verified') {
      const confirmed = await confirm({
        title: t('sso.admin.domains.removeVerified.title', 'Remove verified domain'),
        text: t(
          'sso.admin.domains.removeVerified.confirm',
          'Removing a verified domain immediately removes it from SSO routing and releases ownership. You will need fresh DNS verification to use it again.',
        ),
        confirmText: t('common.remove', 'Remove'),
        variant: 'destructive',
      })
      if (!confirmed) return
    }

    try {
      const removeCall = await runMutationWithContext(
        () => apiCallOrThrow<{ domains?: string[]; domainProofs?: SsoDomainProofPublic[] }>(
          `/api/sso/config/${configId}/domains?domain=${encodeURIComponent(domain)}`,
          {
            method: 'DELETE',
            headers: buildOptimisticLockHeader(configUpdatedAt),
          },
          { errorMessage: t('sso.admin.error.domainRemoveFailed', 'Failed to remove domain') },
        ),
        { domain },
      )
      if (removeCall.result?.domains) {
        setLocalDomains(removeCall.result.domains)
      }
      if (removeCall.result?.domainProofs) {
        setLocalProofs(removeCall.result.domainProofs)
      }
      if (selectedDomain === domain) {
        setSelectedDomain(null)
        setPanelNotice(null)
      }
      onRefresh()
    } catch (err) {
      surfaceSsoAdminError(err, t, t('sso.admin.error.domainRemoveFailed', 'Failed to remove domain'), { onRefresh })
    }
  }

  const handleSubmitRelease = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!releaseTarget) return
    const trimmed = releaseReason.trim()
    if (trimmed.length < 3) {
      setReleaseError(t('sso.admin.domains.release.reasonRequired', 'Enter an audit reason (at least 3 characters).'))
      return
    }
    setIsReleasing(true)
    setReleaseError('')
    try {
      const call = await runMutationWithContext(
        () => apiCallOrThrow<ReleaseResponse>(
          `/api/sso/config/${configId}/domains/release`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...buildOptimisticLockHeader(releaseTarget.updatedAt),
            },
            body: JSON.stringify({ domain: releaseTarget.domain, reason: trimmed }),
          },
          { errorMessage: t('sso.admin.domains.error.releaseFailed', 'Failed to release domain claim') },
        ),
        { domain: releaseTarget.domain, reason: trimmed },
      )
      if (call.result?.domainProofs) {
        setLocalProofs(call.result.domainProofs)
      }
      flash(
        t('sso.admin.domains.release.success', 'Released verified ownership for {domain}', { domain: releaseTarget.domain }),
        'success',
      )
      setReleaseTarget(null)
      setReleaseReason('')
      onRefresh()
    } catch (err) {
      const msg = surfaceSsoAdminError(
        err,
        t,
        t('sso.admin.domains.error.releaseFailed', 'Failed to release domain claim'),
        { onRefresh },
      )
      if (msg) setReleaseError(msg)
    } finally {
      setIsReleasing(false)
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h2 className="mb-2 text-sm font-semibold uppercase text-muted-foreground">
          {t('sso.admin.section.allowedDomains', 'Allowed Domains')}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t(
            'sso.admin.domains.verificationDescription',
            'Add and verify ownership of each email domain with a DNS TXT record before it can route staff sign-in to your SSO provider.',
          )}
        </p>
      </div>

      {domainOwnershipVerificationDisabled && (
        <Alert status="warning" data-testid="sso-domain-compatibility-banner">
          {t(
            'sso.admin.domains.compatibilityModeNotice',
            'Domain ownership enforcement is currently disabled via OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION=true. Verify your domains now before clearing the flag.',
          )}
        </Alert>
      )}

      {isActive && !domainOwnershipVerificationDisabled && verifiedCount === 0 && (
        <Alert status="warning" data-testid="sso-domains-readiness-alert">
          {t(
            'sso.admin.domains.activeUnverifiedWarning',
            'This SSO configuration is active but has no verified domains. Staff sign-in discovery will not route to this provider until at least one domain is verified.',
          )}
        </Alert>
      )}

      <form onSubmit={handleAddDomain} noValidate className="space-y-2">
        <label htmlFor="sso-email-domain" className="block text-sm font-medium">
          {t('sso.admin.domains.inputLabel', 'Email domain')}
        </label>
        <div className="flex items-center gap-2">
          <input
            ref={inputRef}
            id="sso-email-domain"
            type="text"
            className="flex-1 rounded-md border px-3 py-2 text-sm"
            placeholder={t('sso.admin.wizard.domains.placeholder', 'example.com')}
            value={domainInput}
            aria-invalid={!!domainError}
            aria-describedby={domainError ? 'sso-domain-error' : undefined}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => {
              setDomainInput(e.target.value)
              setDomainError('')
            }}
          />
          <Button type="submit" variant="outline" disabled={isAdding}>
            {t('common.add', 'Add')}
          </Button>
        </div>
        {domainError && (
          <p id="sso-domain-error" role="alert" className="text-sm text-destructive">
            {domainError}
          </p>
        )}
      </form>

      {selectedProof && selectedProof.status !== 'verified' && (
        <div
          data-testid="sso-domain-proof-panel"
          className="rounded-lg border bg-muted/30 p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3
                ref={panelHeadingRef}
                tabIndex={-1}
                className="text-sm font-semibold font-mono"
              >
                {selectedProof.domain}
              </h3>
              <span
                data-testid="sso-domain-proof-status"
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${getStatusBadgeClass(selectedProof.status)}`}
              >
                {getStatusLabel(selectedProof.status)}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setSelectedDomain(null)
                setPanelNotice(null)
              }}
            >
              {t('sso.admin.domains.backToDomains', 'Back to domains')}
            </Button>
          </div>

          {panelNotice && (
            <div role="status" data-testid="sso-domain-proof-notice">
              <Alert status={panelNotice.status === 'info' ? 'information' : panelNotice.status}>
                {panelNotice.message}
              </Alert>
            </div>
          )}

          {selectedProof.status === 'pending' && selectedProof.recordValue ? (
            <>
              <p className="text-sm text-muted-foreground">
                {t(
                  'sso.admin.domains.proof.copyHint',
                  'Copy the DNS record name and value into your DNS provider, then run the verification check.',
                )}
              </p>
              <dl className="space-y-2 rounded-md border bg-background p-3 text-sm">
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <dt className="text-xs font-medium uppercase text-muted-foreground">
                    {t('sso.admin.domains.proof.type', 'Type')}
                  </dt>
                  <dd className="font-mono text-xs">{selectedProof.recordType}</dd>
                </div>
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <dt className="text-xs font-medium uppercase text-muted-foreground">
                    {t('sso.admin.domains.proof.name', 'Name')}
                  </dt>
                  <dd className="flex items-center gap-2">
                    <code data-testid="sso-domain-proof-record-name" className="font-mono text-xs break-all">
                      {selectedProof.recordName}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        handleCopy(
                          selectedProof.recordName,
                          t('sso.admin.domains.proof.nameCopied', 'DNS record name copied'),
                        )
                      }
                    >
                      {t('common.copy', 'Copy')}
                    </Button>
                  </dd>
                </div>
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <dt className="text-xs font-medium uppercase text-muted-foreground">
                    {t('sso.admin.domains.proof.value', 'Value')}
                  </dt>
                  <dd className="flex items-center gap-2">
                    <code data-testid="sso-domain-proof-record-value" className="font-mono text-xs break-all">
                      {selectedProof.recordValue}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        handleCopy(
                          selectedProof.recordValue!,
                          t('sso.admin.domains.proof.valueCopied', 'DNS record value copied'),
                        )
                      }
                    >
                      {t('common.copy', 'Copy')}
                    </Button>
                  </dd>
                </div>
              </dl>
              {selectedProof.expiresAt && (
                <p className="text-xs text-muted-foreground">
                  {t('sso.admin.domains.proof.expiresAt', 'Challenge expires on {date}.', {
                    date: formatDateLabel(selectedProof.expiresAt),
                  })}
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t(
                'sso.admin.domains.proof.generateHint',
                'Generate a DNS TXT challenge to view the record instructions for this domain.',
              )}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {selectedProof.status === 'pending' && selectedProof.recordValue && (
              <Button
                type="button"
                size="sm"
                data-testid="sso-domain-verify-button"
                disabled={checkingDomain === selectedProof.domain}
                onClick={() => handleVerifyDomain(selectedProof.domain, selectedProof)}
              >
                {checkingDomain === selectedProof.domain
                  ? t('sso.admin.domains.checkingDns', 'Checking DNS record...')
                  : selectedProof.lastCheckStatus && selectedProof.lastCheckStatus !== 'verified'
                    ? t('sso.admin.domains.retryVerification', 'Retry verification')
                    : t('sso.admin.domains.checkDns', 'Check DNS record')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={issuingDomain === selectedProof.domain || checkingDomain === selectedProof.domain}
              onClick={() => handleIssueChallenge(selectedProof.domain, selectedProof)}
            >
              {selectedProof.status === 'pending'
                ? t('sso.admin.domains.regenerateChallenge', 'Regenerate challenge')
                : t('sso.admin.domains.generateChallenge', 'Generate DNS challenge')}
            </Button>
          </div>
          {checkingDomain === selectedProof.domain && (
            <p role="status" className="text-xs text-muted-foreground">
              {t('sso.admin.domains.checkingDns', 'Checking DNS record...')}
            </p>
          )}
        </div>
      )}

      {releaseTarget && (
        <form
          onSubmit={handleSubmitRelease}
          data-testid="sso-domain-release-form"
          className="rounded-lg border border-status-warning-border bg-status-warning-bg/30 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">
              {t('sso.admin.domains.release.title', 'Release verified ownership for {domain}', {
                domain: releaseTarget.domain,
              })}
            </h3>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setReleaseTarget(null)
                setReleaseReason('')
                setReleaseError('')
              }}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(
              'sso.admin.domains.release.description',
              'This audited super-admin action immediately stops SSO routing for this domain and frees it for fresh DNS verification.',
            )}
          </p>
          <div>
            <label htmlFor="sso-domain-release-reason" className="block text-xs font-medium mb-1">
              {t('sso.admin.domains.release.reasonLabel', 'Audit reason')}
            </label>
            <input
              id="sso-domain-release-reason"
              type="text"
              className="w-full rounded-md border bg-background px-3 py-2 text-sm"
              placeholder={t(
                'sso.admin.domains.release.reasonPlaceholder',
                'e.g., Verified domain ownership dispute ticket #1234',
              )}
              value={releaseReason}
              onChange={(e) => {
                setReleaseReason(e.target.value)
                setReleaseError('')
              }}
            />
            {releaseError && (
              <p role="alert" className="mt-1 text-xs text-destructive">
                {releaseError}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" variant="destructive" disabled={isReleasing}>
              {isReleasing
                ? t('sso.admin.domains.release.releasing', 'Releasing...')
                : t('sso.admin.domains.release.confirmAction', 'Release claim')}
            </Button>
          </div>
        </form>
      )}

      {normalizedDomains.length > 0 ? (
        <div className="space-y-2">
          {normalizedDomains.map((domain) => {
            const proof = proofByDomain.get(domain) ?? null
            const status: SsoDomainProofStatus = proof?.status ?? 'unverified'
            return (
              <div
                key={domain}
                data-testid={`sso-domain-row-${domain}`}
                className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <span className="flex flex-col gap-1 min-w-0">
                  <span className="flex flex-wrap items-center gap-2">
                    <code className="text-sm font-mono break-all">{domain}</code>
                    <span
                      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${getStatusBadgeClass(status)}`}
                    >
                      {getStatusLabel(status)}
                    </span>
                  </span>
                  {status === 'verified' && proof?.verifiedAt && (
                    <span className="text-xs text-muted-foreground">
                      {t('sso.admin.domains.verifiedOn', 'Verified on {date}. Eligible for SSO routing when active.', {
                        date: formatDateLabel(proof.verifiedAt),
                      })}
                    </span>
                  )}
                  {status === 'pending' && proof?.expiresAt && (
                    <span className="text-xs text-muted-foreground">
                      {t('sso.admin.domains.pendingHint', 'DNS TXT verification pending (expires {date}).', {
                        date: formatDateLabel(proof.expiresAt),
                      })}
                    </span>
                  )}
                  {status === 'unverified' && (
                    <span className="text-xs text-muted-foreground">
                      {t('sso.admin.domains.unverifiedHint', 'Generate a DNS TXT challenge to verify ownership.')}
                    </span>
                  )}
                  {status === 'expired' && (
                    <span className="text-xs text-muted-foreground">
                      {t('sso.admin.domains.expiredHint', 'Challenge expired. Generate a fresh DNS TXT challenge.')}
                    </span>
                  )}
                </span>

                <span className="flex flex-wrap items-center gap-2 shrink-0">
                  {status === 'unverified' || status === 'expired' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={issuingDomain === domain}
                      onClick={() => handleIssueChallenge(domain, proof)}
                    >
                      {t('sso.admin.domains.verifyAction', 'Verify domain')}
                    </Button>
                  ) : status === 'pending' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setSelectedDomain(domain)
                        setPanelNotice(
                          proof?.lastCheckStatus && proof.lastCheckStatus !== 'verified'
                            ? {
                                status: 'warning',
                                message: getCheckOutcomeMessage(proof.lastCheckStatus as SsoDomainCheckOutcome),
                              }
                            : null,
                        )
                      }}
                    >
                      {t('sso.admin.domains.viewInstructions', 'DNS instructions')}
                    </Button>
                  ) : null}

                  {status === 'verified' && isSuperAdmin && proof && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setReleaseTarget(proof)
                        setReleaseReason('')
                        setReleaseError('')
                      }}
                    >
                      {t('sso.admin.domains.releaseAction', 'Release claim')}
                    </Button>
                  )}

                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => handleRemoveDomain(domain, proof)}
                  >
                    {t('common.remove', 'Remove')}
                  </Button>
                </span>
              </div>
            )
          })}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground py-4 text-center">
          {t('sso.admin.domains.empty', 'No domains configured. Add and verify at least one domain before activating SSO.')}
        </p>
      )}
      {ConfirmDialogElement}
    </div>
  )
}
