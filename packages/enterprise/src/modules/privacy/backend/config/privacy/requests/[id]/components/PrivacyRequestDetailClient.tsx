'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { DataExitSubjectAction, DataExitSubjectCapabilities, DataExitSubjectPreviewResult, DataExitSubjectResolveResult } from '../../../../../../../../lib/data-exit-subject-contract'
import { PRIVACY_NON_RUN_DISPOSITIONS, PRIVACY_VERIFICATION_METHODS, type PrivacyCloseDisposition, type PrivacyVerificationMethod } from '../../../../../../lib/constants'
import type { PrivacyRequestDetailView, PrivacyRestrictedEvidenceView } from '../../../../../../lib/serialize'
import { derivePrivacyDetailFlags, formatIsoDate, PRIVACY_ACTION_LABEL_KEY, privacyStateBadgeVariant } from '../../../../../../lib/uiHelpers'

const PrivacyRequestConfirmDialog = dynamic(
  () => import('./PrivacyRequestConfirmDialog').then((mod) => mod.PrivacyRequestConfirmDialog),
  { ssr: false },
)

type ReviewSession = { action: DataExitSubjectAction; reviewToken: string; phrase: string; expiresAt: string; requiresIndependentApproval: boolean }
type RequestMutationOptions<TResult> = {
  fallback: string
  locked?: boolean
  target?: 'page' | 'confirm'
  onSuccess: (result: TResult) => void | Promise<void>
}

export type PrivacyRequestDetailClientProps = {
  initialDetail: PrivacyRequestDetailView
  capabilities: DataExitSubjectCapabilities
  permissions: { canReview: boolean; canViewEvidence: boolean; canExecute: boolean }
}

export function PrivacyRequestDetailClient({ initialDetail, capabilities, permissions }: PrivacyRequestDetailClientProps) {
  const t = useT()
  const dataExitEnabled = useModuleEnabled('data_exit')
  const [detail, setDetail] = React.useState(initialDetail)
  const formId = `privacy-request:${detail.id}`
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: formId,
    blockedMessage: t('privacy.errors.validation_failed', 'Check the highlighted inputs and try again.'),
  })
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [resolveInput, setResolveInput] = React.useState('')
  const [verifyForm, setVerifyForm] = React.useState({
    kind: initialDetail.verifiedSubject?.kind ?? initialDetail.candidateSubject?.kind ?? 'customers:person',
    id: initialDetail.verifiedSubject?.id ?? initialDetail.candidateSubject?.id ?? '',
    method: (initialDetail.verificationMethod ?? 'controller_attestation') as PrivacyVerificationMethod,
  })
  const [selectedAction, setSelectedAction] = React.useState<DataExitSubjectAction>(initialDetail.requestedRight === 'access_export' ? 'export' : 'anonymize')
  const [preview, setPreview] = React.useState<DataExitSubjectPreviewResult | null>(null)
  const [reviewSession, setReviewSession] = React.useState<ReviewSession | null>(null)
  const [confirmError, setConfirmError] = React.useState<string | null>(null)
  const [evidence, setEvidence] = React.useState<PrivacyRestrictedEvidenceView | null>(null)
  const [closeDisposition, setCloseDisposition] = React.useState<PrivacyCloseDisposition>('rejected_unverified')

  const confirmTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const mountedRef = React.useRef(true)
  React.useEffect(() => {
    mountedRef.current = true
    setDetail(initialDetail)
    setVerifyForm({
      kind: initialDetail.verifiedSubject?.kind ?? initialDetail.candidateSubject?.kind ?? 'customers:person',
      id: initialDetail.verifiedSubject?.id ?? initialDetail.candidateSubject?.id ?? '',
      method: (initialDetail.verificationMethod ?? 'controller_attestation') as PrivacyVerificationMethod,
    })
    setSelectedAction(initialDetail.requestedRight === 'access_export' ? 'export' : 'anonymize')
    setPreview(null); setReviewSession(null); setEvidence(null); setError(null)
    return () => { mountedRef.current = false }
  }, [initialDetail])
  const reloadDetail = React.useCallback(async () => {
    const res = await apiCall<PrivacyRequestDetailView>(`/api/privacy/requests/${detail.id}`)
    if (mountedRef.current && res.ok && res.result) setDetail(res.result)
  }, [detail.id])
  const mutateRequest = async <TResult,>(
    action: string,
    body: Record<string, unknown>,
    { fallback, locked = false, target = 'page', onSuccess }: RequestMutationOptions<TResult>,
  ) => {
    const setMutationError = target === 'confirm' ? setConfirmError : setError
    const path = `/api/privacy/requests/${detail.id}/${action}`
    const context = {
      formId,
      entityId: 'privacy:privacy_request',
      resourceKind: 'privacy.request',
      recordId: detail.id,
      resourceId: detail.id,
      operation: 'update',
      retryLastMutation,
    } as const
    let response: TResult
    setMutationError(null)
    setBusy(true)
    try {
      await runMutation({
        context,
        mutationPayload: { action },
        headerMode: 'request-local',
        isCurrent: () => mountedRef.current,
        operation: async (requestHeaders) => {
          const headers = new Headers(requestHeaders)
          headers.set('Content-Type', 'application/json')
          if (locked) {
            for (const [name, value] of Object.entries(buildOptimisticLockHeader(detail.updatedAt))) headers.set(name, value)
          }
          const call = await apiCallOrThrow<TResult>(path, { method: 'POST', headers, body: JSON.stringify(body) }, {
            errorMessage: fallback,
            inheritScopedHeaders: false,
          })
          if (!call.result) throw new Error(fallback)
          response = call.result
        },
        onSuccess: async () => {
          setMutationError(null)
          await onSuccess(response)
        },
      })
    } catch (error) {
      if (!mountedRef.current) return
      surfaceRecordConflict(error, t, { onRefresh: () => void reloadDetail() })
      setMutationError(error instanceof Error ? error.message : fallback)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }

  const handleResolveCandidate = async () => {
    const val = resolveInput.trim()
    if (!val) return
    const fallback = t('privacy.errors.data_exit_unavailable', 'Lookup failed.')
    setError(null)
    setBusy(true)
    try {
      const res = await apiCallOrThrow<DataExitSubjectResolveResult>(
        `/api/privacy/requests/${detail.id}/resolve`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifiers: [{ kind: val.includes('@') ? 'email' : 'user_id', value: val }] }) },
        { errorMessage: fallback },
      )
      if (!mountedRef.current) return
      const subject = res.result?.subjects[0]
      if (subject) setVerifyForm((previous) => ({ ...previous, kind: subject.kind, id: subject.id }))
    } catch (error) {
      if (mountedRef.current) setError(error instanceof Error ? error.message : fallback)
    } finally {
      if (mountedRef.current) setBusy(false)
    }
  }
  const handleVerify = () => {
    void mutateRequest<PrivacyRequestDetailView>('verify', {
      subjectRef: { kind: verifyForm.kind.trim(), id: verifyForm.id.trim() },
      verificationMethod: verifyForm.method,
    }, {
      locked: true,
      fallback: t('privacy.errors.validation_failed', 'Verification failed.'),
      onSuccess: (result) => {
        setDetail(result)
        setPreview(null)
        setReviewSession(null)
      },
    })
  }
  const handlePreview = () => {
    void mutateRequest<DataExitSubjectPreviewResult>('actions/preview', { action: selectedAction }, {
      fallback: t('privacy.errors.data_exit_unavailable', 'Preview failed.'),
      onSuccess: setPreview,
    })
  }
  const handleStartConfirm = () => {
    if (!preview) return
    setConfirmError(null)
    void mutateRequest<ReviewSession>('actions/review', { action: selectedAction, planReference: preview.planReference }, {
      locked: true,
      fallback: t('privacy.errors.validation_failed', 'Could not start confirmation.'),
      onSuccess: (result) => setReviewSession({ ...result, action: selectedAction }),
    })
  }
  const handleFinalConfirm = (typedPhrase: string) => {
    if (!reviewSession) return
    void mutateRequest<{ runId?: string | null; status?: string }>(
      'actions/confirm',
      { reviewToken: reviewSession.reviewToken, confirmation: typedPhrase },
      {
        locked: true,
        target: 'confirm',
        fallback: t('privacy.errors.confirmation_phrase_mismatch', 'Confirmation failed.'),
        onSuccess: async () => {
          setReviewSession(null)
          setPreview(null)
          await reloadDetail()
        },
      },
    )
  }
  const handleRetryRun = () => {
    void mutateRequest<PrivacyRequestDetailView>('actions/retry', { runId: detail.linkedRunId ?? undefined }, {
      fallback: t('privacy.errors.retry_unavailable', 'Retry failed.'),
      onSuccess: setDetail,
    })
  }
  const handleClose = (disposition: PrivacyCloseDisposition) => {
    void mutateRequest<PrivacyRequestDetailView>('close', { disposition }, {
      locked: true,
      fallback: t('privacy.errors.cannot_close_active_run', 'Could not update case.'),
      onSuccess: (result) => {
        setDetail(result)
        setEvidence(null)
      },
    })
  }
  const handleToggleEvidence = async () => {
    if (evidence) { setEvidence(null); return }
    setError(null)
    const res = await apiCall<PrivacyRestrictedEvidenceView & { error?: string }>(`/api/privacy/requests/${detail.id}/evidence`)
    if (!mountedRef.current) return
    if (!res.ok || !res.result) { setError(res.result?.error || t('privacy.errors.forbidden', 'Unable to load intake evidence.')); return }
    setEvidence(res.result)
  }

  const { allowedActions, isClosed, isFrozen, canCloseNonRun, canMarkDeliveryExpired, canRecordResponse } = derivePrivacyDetailFlags(detail)

  return (
    <Page>
      <PageBody>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <Link href="/backend/config/privacy/requests" className="text-xs text-muted-foreground underline">{t('privacy.actions.backToInbox', 'Back to inbox')}</Link>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <h1 className="font-mono text-xl font-semibold" data-testid="privacy-detail-receipt">{detail.receipt}</h1>
              <StatusBadge variant={privacyStateBadgeVariant(detail.state)} dot>{t(`privacy.states.${detail.state}`, detail.state)}</StatusBadge>
              <span className="text-xs text-muted-foreground" data-testid="privacy-detail-scope">
                {detail.organizationId ? t('privacy.detail.scopeOrganization', 'Organization scope') : t('privacy.detail.scopeTenantWide', 'Tenant-wide scope')}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(`privacy.rights.${detail.requestedRight}`, detail.requestedRight)} · {t(`privacy.sources.${detail.source}`, detail.source)} · {t('privacy.columns.receivedAt', 'Received')}: {formatIsoDate(detail.receivedAt)} · {t('privacy.columns.reviewTarget', 'Review target')}: {formatIsoDate(detail.reviewTargetAt)}
              {detail.linkedRunStatus ? <> · {t('privacy.detail.linkedRunLabel', 'Linked run')}: <span className="font-mono">{detail.linkedRunStatus}</span></> : null}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {detail.linkedRunId && dataExitEnabled !== false ? (
              <Button asChild variant="outline" size="sm"><Link href={`/backend/config/data-exit/${detail.linkedRunId}`}>{t('privacy.actions.openRun', 'Open Data Exit run')}</Link></Button>
            ) : null}
            {permissions.canViewEvidence ? (
              <Button type="button" variant="outline" size="sm" onClick={() => void handleToggleEvidence()} data-testid="privacy-toggle-evidence">
                {evidence ? t('privacy.actions.hideEvidence', 'Hide intake evidence') : t('privacy.actions.viewEvidence', 'View intake evidence')}
              </Button>
            ) : null}
          </div>
        </div>

        {error ? <Alert variant="destructive" className="mb-4" data-testid="privacy-detail-error"><AlertDescription>{error}</AlertDescription></Alert> : null}

        {evidence ? (
          <div className="mb-4 rounded-lg border bg-card p-4 text-xs space-y-1" data-testid="privacy-evidence-panel">
            <h2 className="text-sm font-semibold">{t('privacy.detail.evidenceCard', 'Restricted intake evidence')}</h2>
            <p className="text-muted-foreground">{t('privacy.detail.evidenceAuditNote', 'Viewing restricted intake evidence records an audit entry without storing evidence values.')}</p>
            <div>{t('privacy.detail.evidenceSourceIp', 'Source IP')}: <span className="font-mono">{evidence.sourceIp ?? '—'}</span> ({evidence.sourceIpAttribution})</div>
            <div>{t('privacy.detail.evidenceControllerRef', 'Controller reference')}: <span className="break-all font-mono">{evidence.controllerReference ?? '—'}</span></div>
            <div>{t('privacy.detail.evidenceRecordedBy', 'Recorded by')}: <span className="font-mono">{evidence.recordedByUserId ?? '—'}</span> ({evidence.recorderActorKind})</div>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <section className="rounded-lg border bg-card p-4 space-y-3">
            <h2 className="text-sm font-semibold">{t('privacy.detail.verificationCard', 'Subject verification')}</h2>
            {!detail.verifiedSubject ? (
              <Alert><AlertDescription>{t('privacy.detail.unverifiedNotice', 'Verify the subject in scope before previewing or queuing Data Exit actions.')}</AlertDescription></Alert>
            ) : (
              <div className="rounded-md border bg-muted/40 p-3 text-xs space-y-1">
                <div>{t('privacy.detail.verifiedLabel', 'Verified subject')}: <span className="font-mono font-medium">{detail.verifiedSubject.kind}:{detail.verifiedSubject.id}</span></div>
                <div>{t('privacy.detail.verificationMethod', 'Verification method')}: <span className="font-medium">{detail.verificationMethod ? t(`privacy.verificationMethods.${detail.verificationMethod}`, detail.verificationMethod) : '—'}</span></div>
              </div>
            )}
            {permissions.canReview && !isClosed && !isFrozen ? (
              <div className="space-y-2">
                {capabilities.available ? (
                  <div className="flex gap-2">
                    <Input className="min-w-0" value={resolveInput} onChange={(e) => setResolveInput(e.target.value)} placeholder={t('privacy.detail.resolveIdentifierPlaceholder', 'Email or user ID to resolve')} data-testid="privacy-resolve-input" />
                    <Button type="button" size="sm" variant="outline" disabled={busy || !resolveInput.trim()} onClick={handleResolveCandidate} data-testid="privacy-resolve-btn">{t('privacy.actions.resolveCandidate', 'Resolve candidate')}</Button>
                  </div>
                ) : null}
                <div className="grid grid-cols-2 gap-2">
                  <Input value={verifyForm.kind} onChange={(e) => setVerifyForm((p) => ({ ...p, kind: e.target.value }))} placeholder="customers:person" data-testid="privacy-verify-kind" />
                  <Input value={verifyForm.id} onChange={(e) => setVerifyForm((p) => ({ ...p, id: e.target.value }))} placeholder={t('privacy.detail.subjectIdPlaceholder', 'Subject UUID')} data-testid="privacy-verify-id" />
                </div>
                <select value={verifyForm.method} onChange={(e) => setVerifyForm((p) => ({ ...p, method: e.target.value as PrivacyVerificationMethod }))} className="h-9 w-full rounded-md border bg-background px-2 text-sm" data-testid="privacy-verify-method">
                  {PRIVACY_VERIFICATION_METHODS.map((m) => <option key={m} value={m}>{t(`privacy.verificationMethods.${m}`, m)}</option>)}
                </select>
                <Button type="button" size="sm" disabled={busy || !capabilities.available || !verifyForm.id.trim()} onClick={handleVerify} data-testid="privacy-verify-submit">{t('privacy.actions.verify', 'Verify subject')}</Button>
              </div>
            ) : null}
          </section>

          <section className="rounded-lg border bg-card p-4 space-y-3">
            <h2 className="text-sm font-semibold">{t('privacy.detail.impactCard', 'Data Exit impact & confirmation')}</h2>
            {!capabilities.available ? <Alert><AlertDescription>{t('privacy.detail.dataExitUnavailable', 'Data Exit subject service is unavailable.')}</AlertDescription></Alert> : null}
            {permissions.canExecute && detail.verifiedSubject && !isClosed && !isFrozen && !detail.appliedDestructiveEffect ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <select value={selectedAction} onChange={(e) => { setSelectedAction(e.target.value as DataExitSubjectAction); setPreview(null) }} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="privacy-action-select">
                    {allowedActions.map((act) => <option key={act} value={act}>{t(PRIVACY_ACTION_LABEL_KEY[act], act)}</option>)}
                  </select>
                  <Button type="button" size="sm" variant="outline" disabled={busy || !capabilities.available} onClick={handlePreview} data-testid="privacy-preview-btn">{t('privacy.actions.preview', 'Review impact')}</Button>
                </div>
                {preview ? (
                  <div className="rounded-md border bg-muted/40 p-3 text-xs space-y-2" data-testid="privacy-preview-panel">
                    <div>{t('privacy.detail.affectedModules', 'Affected modules')}: {preview.modules.map((m) => m.moduleId).join(', ') || preview.modules.length} · {t('privacy.detail.previewRecords', 'Records')}: {preview.totals.records} · {t('privacy.detail.previewFiles', 'Files')}: {preview.totals.files}</div>
                    {preview.retainedCategories.length > 0 ? <div>{t('privacy.detail.retainedCategories', 'Retained categories')}: {preview.retainedCategories.map((c) => `${c.moduleId}:${c.category}`).join(', ')}</div> : null}
                    {preview.blockers.length > 0 ? <div className="text-status-error-text">{t('privacy.detail.blockers', 'Blockers')}: {preview.blockers.map((b) => b.reason).join('; ')}</div> : null}
                    <Button ref={confirmTriggerRef} type="button" size="sm" disabled={busy || preview.blockers.length > 0} onClick={handleStartConfirm} data-testid="privacy-continue-confirm-btn">{t('privacy.actions.continueConfirm', 'Continue to confirmation')}</Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {permissions.canExecute && detail.linkedRunStatus === 'incomplete' && detail.linkedRun?.retryable && !isClosed ? (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={handleRetryRun} data-testid="privacy-retry-run-btn">{t('privacy.actions.retry', 'Retry incomplete run')}</Button>
            ) : null}
            {permissions.canReview && !isClosed ? (
              <div className="border-t pt-3 space-y-2">
                {canRecordResponse ? (
                  <Button type="button" size="sm" disabled={busy} onClick={() => handleClose('response_sent')} data-testid="privacy-record-response-btn">{t('privacy.actions.recordResponse', 'Record response sent')}</Button>
                ) : canMarkDeliveryExpired ? (
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => handleClose('delivery_expired')} data-testid="privacy-delivery-expired-btn">{t('privacy.actions.recordDeliveryExpired', 'Mark export delivery expired')}</Button>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <select aria-label={t('privacy.detail.dispositionLabel', 'Closure disposition')} value={closeDisposition} onChange={(e) => setCloseDisposition(e.target.value as PrivacyCloseDisposition)} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="privacy-close-disposition">
                      {PRIVACY_NON_RUN_DISPOSITIONS.map((d) => <option key={d} value={d}>{t(`privacy.dispositions.${d}`, d)}</option>)}
                    </select>
                    <Button type="button" size="sm" variant="outline" disabled={busy || !canCloseNonRun} onClick={() => handleClose(closeDisposition)} data-testid="privacy-close-submit">{t('privacy.actions.closeCase', 'Close request')}</Button>
                  </div>
                )}
              </div>
            ) : null}
          </section>
        </div>

        <section className="mt-4 rounded-lg border bg-card p-4">
          <h2 className="mb-2 text-sm font-semibold">{t('privacy.detail.historyCard', 'Decision history')}</h2>
          <ul className="space-y-1 text-xs">
            {detail.events.map((ev) => (
              <li key={ev.id} className="flex flex-wrap justify-between border-b py-1 last:border-b-0">
                <span>{t(`privacy.decisions.${ev.decisionCode}`, ev.decisionCode)}{ev.action ? ` (${t(PRIVACY_ACTION_LABEL_KEY[ev.action], ev.action)})` : ''}{ev.disposition ? ` — ${t(`privacy.dispositions.${ev.disposition}`, ev.disposition)}` : ''}</span>
                <span className="text-muted-foreground">{formatIsoDate(ev.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>

        {reviewSession ? (
          <PrivacyRequestConfirmDialog
            open action={reviewSession.action} subjectLabel={detail.verifiedSubject ? `${detail.verifiedSubject.kind}:${detail.verifiedSubject.id}` : ''}
            phrase={reviewSession.phrase} expiresAt={reviewSession.expiresAt} requiresIndependentApproval={reviewSession.requiresIndependentApproval}
            submitting={busy} error={confirmError} triggerRef={confirmTriggerRef}
            onCancel={() => { setReviewSession(null); setConfirmError(null); window.setTimeout(() => { if (mountedRef.current) confirmTriggerRef.current?.focus() }, 0) }}
            onConfirm={handleFinalConfirm}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}
