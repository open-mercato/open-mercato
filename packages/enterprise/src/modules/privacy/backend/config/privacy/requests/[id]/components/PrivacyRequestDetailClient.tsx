'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type { DataExitSubjectAction, DataExitSubjectCapabilities, DataExitSubjectPreviewResult } from '../../../../../../../../lib/data-exit-subject-contract'
import { PRIVACY_NON_RUN_DISPOSITIONS, PRIVACY_VERIFICATION_METHODS, type PrivacyCloseDisposition, type PrivacyVerificationMethod } from '../../../../../../lib/constants'
import type { PrivacyRequestDetailView, PrivacyRestrictedEvidenceView } from '../../../../../../lib/serialize'
import { formatIsoDate, privacyStateBadgeVariant } from '../../../../../../lib/uiHelpers'

const PrivacyRequestConfirmDialog = dynamic(
  () => import('./PrivacyRequestConfirmDialog').then((mod) => mod.PrivacyRequestConfirmDialog),
  { ssr: false },
)

type ReviewSession = {
  action: DataExitSubjectAction
  reviewToken: string
  phrase: string
  expiresAt: string
  requiresIndependentApproval: boolean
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
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [verifyForm, setVerifyForm] = React.useState({
    kind: initialDetail.verifiedSubject?.kind ?? initialDetail.candidateSubject?.kind ?? 'customers:person',
    id: initialDetail.verifiedSubject?.id ?? initialDetail.candidateSubject?.id ?? '',
    method: (initialDetail.verificationMethod ?? 'controller_attestation') as PrivacyVerificationMethod,
  })
  const [selectedAction, setSelectedAction] = React.useState<DataExitSubjectAction>(
    initialDetail.requestedRight === 'access_export' ? 'export' : 'anonymize',
  )
  const [preview, setPreview] = React.useState<DataExitSubjectPreviewResult | null>(null)
  const [reviewSession, setReviewSession] = React.useState<ReviewSession | null>(null)
  const [confirmError, setConfirmError] = React.useState<string | null>(null)
  const [evidence, setEvidence] = React.useState<PrivacyRestrictedEvidenceView | null>(null)
  const [closeDisposition, setCloseDisposition] = React.useState<PrivacyCloseDisposition>('rejected_unverified')

  const confirmTriggerRef = React.useRef<HTMLButtonElement | null>(null)
  const mountedRef = React.useRef(true)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setEvidence(null)
      setReviewSession(null)
    }
  }, [initialDetail.id])

  const reloadDetail = async () => {
    const res = await apiCall<PrivacyRequestDetailView>(`/api/privacy/requests/${detail.id}`)
    if (mountedRef.current && res.ok && res.result) setDetail(res.result)
  }

  const runLockedPost = <T,>(path: string, body: Record<string, unknown>) =>
    withScopedApiRequestHeaders(buildOptimisticLockHeader(detail.updatedAt), () =>
      apiCall<T & { error?: string }>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    )

  const handleVerify = async () => {
    setError(null); setBusy(true)
    const res = await runLockedPost<PrivacyRequestDetailView>(`/api/privacy/requests/${detail.id}/verify`, {
      subjectRef: { kind: verifyForm.kind.trim(), id: verifyForm.id.trim() },
      verificationMethod: verifyForm.method,
    })
    if (!mountedRef.current) return
    setBusy(false)
    if (!res.ok || !res.result) { setError(res.result?.error || t('privacy.errors.validation_failed', 'Verification failed.')); return }
    setDetail(res.result); setPreview(null); setReviewSession(null)
  }

  const handlePreview = async () => {
    setError(null); setBusy(true)
    const res = await apiCall<DataExitSubjectPreviewResult & { error?: string }>(`/api/privacy/requests/${detail.id}/actions/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: selectedAction }),
    })
    if (!mountedRef.current) return
    setBusy(false)
    if (!res.ok || !res.result) { setError(res.result?.error || t('privacy.errors.data_exit_unavailable', 'Preview failed.')); return }
    setPreview(res.result)
  }

  const handleStartConfirm = async () => {
    if (!preview) return
    setError(null); setConfirmError(null); setBusy(true)
    const res = await runLockedPost<ReviewSession>(`/api/privacy/requests/${detail.id}/actions/review`, {
      action: selectedAction, planReference: preview.planReference,
    })
    if (!mountedRef.current) return
    setBusy(false)
    if (!res.ok || !res.result) { setError(res.result?.error || t('privacy.errors.validation_failed', 'Could not start confirmation.')); return }
    setReviewSession({ ...res.result, action: selectedAction })
  }

  const handleFinalConfirm = async (typedPhrase: string) => {
    if (!reviewSession) return
    setConfirmError(null); setBusy(true)
    const res = await runLockedPost<{ runId?: string | null; status?: string }>(`/api/privacy/requests/${detail.id}/actions/confirm`, {
      reviewToken: reviewSession.reviewToken, confirmation: typedPhrase,
    })
    if (!mountedRef.current) return
    setBusy(false)
    if (!res.ok) { setConfirmError(res.result?.error || t('privacy.errors.confirmation_phrase_mismatch', 'Confirmation failed.')); return }
    setReviewSession(null); setPreview(null)
    await reloadDetail()
  }

  const handleClose = async (disposition: PrivacyCloseDisposition) => {
    setError(null); setBusy(true)
    const res = await runLockedPost<PrivacyRequestDetailView>(`/api/privacy/requests/${detail.id}/close`, { disposition })
    if (!mountedRef.current) return
    setBusy(false)
    if (!res.ok || !res.result) { setError(res.result?.error || t('privacy.errors.cannot_close_active_run', 'Could not update case.')); return }
    setDetail(res.result); setEvidence(null)
  }

  const handleToggleEvidence = async () => {
    if (evidence) { setEvidence(null); return }
    setError(null)
    const res = await apiCall<PrivacyRestrictedEvidenceView & { error?: string }>(`/api/privacy/requests/${detail.id}/evidence`)
    if (!mountedRef.current) return
    if (!res.ok || !res.result) { setError(res.result?.error || t('privacy.errors.forbidden', 'Unable to load intake evidence.')); return }
    setEvidence(res.result)
  }

  const allowedActions: DataExitSubjectAction[] = detail.requestedRight === 'access_export' ? ['export'] : ['anonymize', 'hard_delete']
  const isClosed = detail.state === 'closed'
  const isFrozen = detail.state === 'dispatching' || detail.state === 'processing' || detail.state === 'pending_approval'

  return (
    <Page>
      <PageBody>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <Link href="/backend/config/privacy/requests" className="text-xs text-muted-foreground underline">{t('privacy.actions.backToInbox', 'Back to inbox')}</Link>
            <div className="mt-1 flex items-center gap-3">
              <h1 className="font-mono text-xl font-semibold" data-testid="privacy-detail-receipt">{detail.receipt}</h1>
              <StatusBadge variant={privacyStateBadgeVariant(detail.state)} dot>{t(`privacy.states.${detail.state}`, detail.state)}</StatusBadge>
            </div>
            <p className="text-xs text-muted-foreground">
              {t(`privacy.rights.${detail.requestedRight}`, detail.requestedRight)} · {t(`privacy.sources.${detail.source}`, detail.source)} · {t('privacy.columns.receivedAt', 'Received')}: {formatIsoDate(detail.receivedAt)} · {t('privacy.columns.reviewTarget', 'Review target')}: {formatIsoDate(detail.reviewTargetAt)}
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
            <div>Source IP: <span className="font-mono">{evidence.sourceIp ?? '—'}</span> ({evidence.sourceIpAttribution})</div>
            <div>Controller reference: <span className="font-mono">{evidence.controllerReference ?? '—'}</span></div>
            <div>Recorded by: <span className="font-mono">{evidence.recordedByUserId ?? '—'}</span> ({evidence.recorderActorKind})</div>
          </div>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-2">
          <section className="rounded-lg border bg-card p-4 space-y-3">
            <h2 className="text-sm font-semibold">{t('privacy.detail.verificationCard', 'Subject verification')}</h2>
            {!detail.verifiedSubject ? (
              <Alert><AlertDescription>{t('privacy.detail.unverifiedNotice', 'Verify the subject in scope before previewing or queuing Data Exit actions.')}</AlertDescription></Alert>
            ) : (
              <div className="rounded-md border bg-muted/40 p-3 text-xs space-y-1">
                <div>{t('privacy.detail.verifiedLabel', 'Verified subject')}: <span className="font-mono font-medium">{detail.verifiedSubject.kind}:{detail.verifiedSubject.id}</span></div>
                <div>{t('privacy.detail.verificationMethod', 'Verification method')}: <span className="font-medium">{detail.verificationMethod}</span></div>
              </div>
            )}
            {permissions.canReview && !isClosed && !isFrozen ? (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <Input value={verifyForm.kind} onChange={(e) => setVerifyForm((p) => ({ ...p, kind: e.target.value }))} placeholder="customers:person" data-testid="privacy-verify-kind" />
                  <Input value={verifyForm.id} onChange={(e) => setVerifyForm((p) => ({ ...p, id: e.target.value }))} placeholder="Subject UUID" data-testid="privacy-verify-id" />
                </div>
                <select value={verifyForm.method} onChange={(e) => setVerifyForm((p) => ({ ...p, method: e.target.value as PrivacyVerificationMethod }))} className="h-9 w-full rounded-md border bg-background px-2 text-sm" data-testid="privacy-verify-method">
                  {PRIVACY_VERIFICATION_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
                <Button type="button" size="sm" disabled={busy || !verifyForm.id.trim()} onClick={() => void handleVerify()} data-testid="privacy-verify-submit">{t('privacy.actions.verify', 'Verify subject')}</Button>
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
                    {allowedActions.map((act) => <option key={act} value={act}>{act}</option>)}
                  </select>
                  <Button type="button" size="sm" variant="outline" disabled={busy || !capabilities.available} onClick={() => void handlePreview()} data-testid="privacy-preview-btn">{t('privacy.actions.preview', 'Review impact')}</Button>
                </div>
                {preview ? (
                  <div className="rounded-md border bg-muted/40 p-3 text-xs space-y-2" data-testid="privacy-preview-panel">
                    <div>{t('privacy.detail.affectedModules', 'Affected modules')}: {preview.modules.length} · Records: {preview.totals.records} · Files: {preview.totals.files}</div>
                    {preview.blockers.length > 0 ? <div className="text-destructive">{t('privacy.detail.blockers', 'Blockers')}: {preview.blockers.map((b) => b.reason).join('; ')}</div> : null}
                    <Button ref={confirmTriggerRef} type="button" size="sm" disabled={busy || preview.blockers.length > 0} onClick={() => void handleStartConfirm()} data-testid="privacy-continue-confirm-btn">{t('privacy.actions.continueConfirm', 'Continue to confirmation')}</Button>
                  </div>
                ) : null}
              </div>
            ) : null}
            {permissions.canReview && !isClosed ? (
              <div className="border-t pt-3 space-y-2">
                {detail.linkedRunStatus === 'completed' ? (
                  <Button type="button" size="sm" disabled={busy} onClick={() => void handleClose('response_sent')} data-testid="privacy-record-response-btn">{t('privacy.actions.recordResponse', 'Record response sent')}</Button>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <select value={closeDisposition} onChange={(e) => setCloseDisposition(e.target.value as PrivacyCloseDisposition)} className="h-9 rounded-md border bg-background px-2 text-sm" data-testid="privacy-close-disposition">
                      {PRIVACY_NON_RUN_DISPOSITIONS.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <Button type="button" size="sm" variant="outline" disabled={busy || isFrozen} onClick={() => void handleClose(closeDisposition)} data-testid="privacy-close-submit">{t('privacy.actions.closeCase', 'Close request')}</Button>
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
                <span className="font-mono">{ev.decisionCode}{ev.action ? ` (${ev.action})` : ''}{ev.disposition ? ` — ${ev.disposition}` : ''}</span>
                <span className="text-muted-foreground">{formatIsoDate(ev.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>

        {reviewSession ? (
          <PrivacyRequestConfirmDialog
            open
            action={reviewSession.action}
            subjectLabel={detail.verifiedSubject ? `${detail.verifiedSubject.kind}:${detail.verifiedSubject.id}` : ''}
            phrase={reviewSession.phrase}
            expiresAt={reviewSession.expiresAt}
            requiresIndependentApproval={reviewSession.requiresIndependentApproval}
            submitting={busy}
            error={confirmError}
            triggerRef={confirmTriggerRef}
            onCancel={() => { setReviewSession(null); setConfirmError(null) }}
            onConfirm={(typedPhrase) => void handleFinalConfirm(typedPhrase)}
          />
        ) : null}
      </PageBody>
    </Page>
  )
}
