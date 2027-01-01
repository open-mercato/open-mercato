import type { DataExitSubjectAction, DataExitSubjectRunSummary, DataExitSubjectTarget } from '../../../lib/data-exit-subject-contract'
import type { PrivacyRequest, PrivacyRequestAction, PrivacyRequestEvent } from '../data/entities'
import {
  projectPortalStatus,
  type PrivacyActionConfirmationState,
  type PrivacyCloseDisposition,
  type PrivacyDecisionCode,
  type PrivacyIdentityAssuranceState,
  type PrivacyIpAttribution,
  type PrivacyPortalStatus,
  type PrivacyRecorderActorKind,
  type PrivacyRequestSource,
  type PrivacyRequestState,
  type PrivacyRequestedRight,
  type PrivacyRequesterActorKind,
  type PrivacyVerificationMethod,
} from './constants'

export type PrivacyRequestListRow = {
  id: string
  receipt: string
  tenantId: string
  organizationId: string | null
  requestedRight: PrivacyRequestedRight
  source: PrivacyRequestSource
  identityAssuranceState: PrivacyIdentityAssuranceState
  state: PrivacyRequestState
  subjectLabel: string | null
  hasVerifiedSubject: boolean
  hasControllerReference: boolean
  linkedRunId: string | null
  linkedRunStatus: string | null
  linkedRunAction: DataExitSubjectAction | null
  appliedDestructiveEffect: boolean
  disposition: PrivacyCloseDisposition | null
  receivedAt: string
  reviewTargetAt: string
  createdAt: string
  updatedAt: string
  closedAt: string | null
  responseRecordedAt: string | null
  nextAction: 'verify' | 'review_action' | 'await_run' | 'approve_run' | 'retry_run' | 'record_response' | 'closed'
}

export type PrivacyRequestActionView = {
  id: string
  attemptId: string
  action: DataExitSubjectAction
  confirmationState: PrivacyActionConfirmationState
  requiresIndependentApproval: boolean
  linkedRunId: string | null
  linkedRunStatus: string | null
  appliedEffects: boolean
  deliveryExpiredAt: string | null
  lastErrorCode: string | null
  expiresAt: string
  confirmedAt: string | null
  createdAt: string
}

export type PrivacyRequestEventView = {
  id: string
  actorKind: 'customer' | 'staff' | 'system' | 'mcp'
  actorUserId: string | null
  decisionCode: PrivacyDecisionCode
  action: DataExitSubjectAction | null
  attemptId: string | null
  linkedRunId: string | null
  disposition: PrivacyCloseDisposition | null
  createdAt: string
}

export type PrivacyRequestDetailView = PrivacyRequestListRow & {
  requesterActorKind: PrivacyRequesterActorKind
  recorderActorKind: PrivacyRecorderActorKind
  recordedByUserId: string | null
  approvedByUserId: string | null
  candidateSubject: DataExitSubjectTarget | null
  verifiedSubject: DataExitSubjectTarget | null
  verificationMethod: PrivacyVerificationMethod | null
  verifiedByUserId: string | null
  verifiedAt: string | null
  closedByUserId: string | null
  evidenceScrubbedAt: string | null
  retentionExpiresAt: string | null
  activeActionId: string | null
  linkedRun: DataExitSubjectRunSummary | null
  actions: PrivacyRequestActionView[]
  events: PrivacyRequestEventView[]
}

export type PrivacyRestrictedEvidenceView = {
  requestId: string
  receipt: string
  source: PrivacyRequestSource
  requesterActorKind: PrivacyRequesterActorKind
  recorderActorKind: PrivacyRecorderActorKind
  recordedByUserId: string | null
  approvedByUserId: string | null
  sourceIp: string | null
  sourceIpAttribution: PrivacyIpAttribution
  sourceIpExpiresAt: string | null
  sourceIpScrubbedAt: string | null
  controllerReference: string | null
  receivedAt: string
  createdAt: string
}

export type PrivacyPortalReceiptView = {
  receipt: string
  receivedAt: string
  status: PrivacyPortalStatus
}

function computeNextAction(row: PrivacyRequest, retryable: boolean): PrivacyRequestListRow['nextAction'] {
  if (row.state === 'closed') return 'closed'
  if (row.state === 'pending_approval') return 'approve_run'
  if (row.state === 'dispatching' || row.state === 'processing') return 'await_run'
  if (row.state === 'ready_for_response') return 'record_response'
  if (row.state === 'attention_required') {
    return row.linkedRunStatus === 'incomplete' && retryable ? 'retry_run' : 'review_action'
  }
  if (!row.verifiedSubject) return 'verify'
  return 'review_action'
}

export function sanitizeMaskedLabel(raw: string | undefined): string | undefined {
  const segments = raw?.split(',').map((value) => value.trim()).flatMap((value) => {
    const email = /^([^\s@,]+)@([\p{L}\d*-]+(?:\.[\p{L}\d-]+)+)$/u.exec(value)
    if (email) {
      const [, local, domain] = email
      return [`${local === '*' ? '*' : `${Array.from(local)[0]}***`}@${domain}`]
    }
    const maskedNameOrId = /^(?:(?:[\p{L}\p{N}]?\*{1,4})(?: [\p{L}\p{N}]?\*{1,4})*|[\p{L}\p{N}]\*{3}[\p{L}\p{N}]{2})$/u
    const maskedPhone = /^(?:\+\d{2} )?\*{3} \*{2} \d{2}$/
    return maskedNameOrId.test(value) || maskedPhone.test(value) ? [value] : []
  })
  const label = segments?.join(', ')
  return label ? label.slice(0, 120) : undefined
}

function projectSubject(target: DataExitSubjectTarget | null | undefined): DataExitSubjectTarget | null {
  if (!target) return null
  const maskedLabel = sanitizeMaskedLabel(target.maskedLabel)
  return { kind: target.kind, id: target.id, ...(maskedLabel ? { maskedLabel } : {}) }
}

function projectSubjectLabel(row: PrivacyRequest): string | null {
  const subject = projectSubject(row.verifiedSubject ?? row.candidateSubject)
  if (!subject) return null
  if (subject.maskedLabel) return subject.maskedLabel
  const safeKind = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/.test(subject.kind)
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(subject.id)
  return safeKind && uuid ? `${subject.kind}:${subject.id.slice(0, 8)}` : null
}

/**
 * Minimized staff inbox row projection. Strictly excludes `sourceIp` and raw identifiers.
 */
export function serializeRequestListRow(row: PrivacyRequest, retryable = false): PrivacyRequestListRow {
  return {
    id: row.id,
    receipt: row.receipt,
    tenantId: row.tenantId,
    organizationId: row.organizationId ?? null,
    requestedRight: row.requestedRight,
    source: row.source,
    identityAssuranceState: row.identityAssuranceState,
    state: row.state,
    subjectLabel: projectSubjectLabel(row),
    hasVerifiedSubject: Boolean(row.verifiedSubject),
    hasControllerReference: Boolean(row.controllerReference),
    linkedRunId: row.linkedRunId ?? null,
    linkedRunStatus: row.linkedRunStatus ?? null,
    linkedRunAction: row.linkedRunAction ?? null,
    appliedDestructiveEffect: Boolean(row.appliedDestructiveEffect),
    disposition: row.disposition ?? null,
    receivedAt: row.receivedAt.toISOString(),
    reviewTargetAt: row.reviewTargetAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    responseRecordedAt: row.responseRecordedAt ? row.responseRecordedAt.toISOString() : null,
    nextAction: computeNextAction(row, retryable),
  }
}

export function serializeActionView(action: PrivacyRequestAction): PrivacyRequestActionView {
  return {
    id: action.id,
    attemptId: action.attemptId,
    action: action.action,
    confirmationState: action.confirmationState,
    requiresIndependentApproval: Boolean(action.requiresIndependentApproval),
    linkedRunId: action.linkedRunId ?? null,
    linkedRunStatus: action.linkedRunStatus ?? null,
    appliedEffects: Boolean(action.appliedEffects),
    deliveryExpiredAt: action.deliveryExpiredAt ? action.deliveryExpiredAt.toISOString() : null,
    lastErrorCode: action.lastErrorCode ?? null,
    expiresAt: action.expiresAt.toISOString(),
    confirmedAt: action.confirmedAt ? action.confirmedAt.toISOString() : null,
    createdAt: action.createdAt.toISOString(),
  }
}

export function serializeEventView(event: PrivacyRequestEvent): PrivacyRequestEventView {
  return {
    id: event.id,
    actorKind: event.actorKind,
    actorUserId: event.actorUserId ?? null,
    decisionCode: event.decisionCode,
    action: event.action ?? null,
    attemptId: event.attemptId ?? null,
    linkedRunId: event.linkedRunId ?? null,
    disposition: event.disposition ?? null,
    createdAt: event.createdAt.toISOString(),
  }
}

export function serializeRequestDetail(
  row: PrivacyRequest,
  actions: PrivacyRequestAction[],
  events: PrivacyRequestEvent[],
  linkedRun: DataExitSubjectRunSummary | null = null,
): PrivacyRequestDetailView {
  return {
    ...serializeRequestListRow(row, linkedRun?.retryable),
    requesterActorKind: row.requesterActorKind,
    recorderActorKind: row.recorderActorKind,
    recordedByUserId: row.recordedByUserId ?? null,
    approvedByUserId: row.approvedByUserId ?? null,
    candidateSubject: projectSubject(row.candidateSubject),
    verifiedSubject: projectSubject(row.verifiedSubject),
    verificationMethod: row.verificationMethod ?? null,
    verifiedByUserId: row.verifiedByUserId ?? null,
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
    closedByUserId: row.closedByUserId ?? null,
    evidenceScrubbedAt: row.evidenceScrubbedAt ? row.evidenceScrubbedAt.toISOString() : null,
    retentionExpiresAt: row.retentionExpiresAt ? row.retentionExpiresAt.toISOString() : null,
    activeActionId: row.activeActionId ?? null,
    linkedRun,
    actions: actions.map(serializeActionView),
    events: events.map(serializeEventView),
  }
}

export function serializeRestrictedEvidence(row: PrivacyRequest): PrivacyRestrictedEvidenceView {
  const now = Date.now()
  const expired = row.sourceIpExpiresAt ? row.sourceIpExpiresAt.getTime() <= now : false
  return {
    requestId: row.id,
    receipt: row.receipt,
    source: row.source,
    requesterActorKind: row.requesterActorKind,
    recorderActorKind: row.recorderActorKind,
    recordedByUserId: row.recordedByUserId ?? null,
    approvedByUserId: row.approvedByUserId ?? null,
    sourceIp: expired || row.sourceIpScrubbedAt ? null : (row.sourceIp ?? null),
    sourceIpAttribution: expired && !row.sourceIpScrubbedAt ? 'scrubbed' : row.sourceIpAttribution,
    sourceIpExpiresAt: row.sourceIpExpiresAt ? row.sourceIpExpiresAt.toISOString() : null,
    sourceIpScrubbedAt: row.sourceIpScrubbedAt ? row.sourceIpScrubbedAt.toISOString() : null,
    controllerReference: row.controllerReference ?? null,
    receivedAt: row.receivedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  }
}

export function serializePortalReceipt(row: PrivacyRequest): PrivacyPortalReceiptView {
  return {
    receipt: row.receipt,
    receivedAt: row.receivedAt.toISOString(),
    status: projectPortalStatus(row.state),
  }
}
