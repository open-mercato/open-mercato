/**
 * Shared public contract between Enterprise `privacy` (request intake & governance)
 * and Enterprise `data_exit` (subject resolution, preview, export, anonymization,
 * erasure, approval, and retry execution).
 *
 * Lives in `@open-mercato/enterprise/lib/data-exit-subject-contract` so peer
 * Enterprise modules never import each other's internals and can be extracted
 * independently without reverse dependencies.
 */

export const DATA_EXIT_SUBJECT_SERVICE_DI_KEY = 'dataExitSubjectService'
export const DATA_EXIT_SUBJECT_ERASURE_DELEGATE_DI_KEY = 'dataExitSubjectErasureDelegate'

export const DATA_EXIT_SUBJECT_ACTIONS = ['export', 'anonymize', 'hard_delete'] as const
export type DataExitSubjectAction = (typeof DATA_EXIT_SUBJECT_ACTIONS)[number]

export const DATA_EXIT_SUBJECT_RUN_STATUSES = [
  'scheduled',
  'queued',
  'running',
  'pending_approval',
  'completed',
  'incomplete',
  'failed',
  'cancelled',
  'expired',
  'refused',
] as const
export type DataExitSubjectRunStatus = (typeof DATA_EXIT_SUBJECT_RUN_STATUSES)[number]

export const DATA_EXIT_ACTION_REQUIRED_FEATURE: Record<DataExitSubjectAction, string> = {
  export: 'data_exit.subject_export',
  anonymize: 'data_exit.subject_anonymize',
  hard_delete: 'data_exit.subject_delete',
}

export const DATA_EXIT_ERASURE_APPROVE_FEATURE = 'data_exit.subject_erasure_approve'

export type DataExitSubjectScope = {
  tenantId: string
  organizationId: string | null
}

export type DataExitSubjectActor = {
  userId: string | null
  tenantId: string | null
  organizationId: string | null
  isSuperAdmin: boolean
  features: readonly string[]
  allowedOrganizationIds: readonly string[] | null
  isApiKey?: boolean
}

export type DataExitSubjectTarget = {
  kind: string
  id: string
  maskedLabel?: string
}

export type DataExitSubjectResolvedCandidate = DataExitSubjectTarget & {
  maskedLabel: string
  matchedBy: Array<{ kind: string; moduleId: string }>
  defaultSelected: boolean
}

export type DataExitSubjectResolveResult = {
  subjects: DataExitSubjectResolvedCandidate[]
  unmatchedKinds: string[]
  scanIncomplete: boolean
  lookupFailures?: Array<{ classId: string; moduleId: string }>
}

export type DataExitSubjectPreviewModuleRow = {
  moduleId: string
  classId: string
  records: number
  files: number
  bytes: number | null
  retained?: boolean
  blocked?: boolean
  reason?: string
}

export type DataExitSubjectRetainedCategory = {
  moduleId: string
  category: string
  reason: string
}

export type DataExitSubjectBlocker = {
  moduleId: string
  code: string
  reason: string
}

export type DataExitSubjectPreviewResult = {
  planReference: string
  planDigest: string
  action: DataExitSubjectAction
  scope: DataExitSubjectScope
  subjects: DataExitSubjectTarget[]
  modules: DataExitSubjectPreviewModuleRow[]
  retainedCategories: DataExitSubjectRetainedCategory[]
  blockers: DataExitSubjectBlocker[]
  totals: {
    records: number
    files: number
    bytes: number
  }
  requiresIndependentApproval: boolean
  expiresAt: string
}

export type DataExitSubjectOriginRef = {
  kind: 'privacy_request'
  requestId: string
  attemptId: string
  receipt: string
}

export type DataExitSubjectAdmitInput = {
  actor: DataExitSubjectActor
  scope: DataExitSubjectScope
  action: DataExitSubjectAction
  subjects: DataExitSubjectTarget[]
  planReference: string
  planDigest: string
  originKey: string
  originRef: DataExitSubjectOriginRef
}

export type DataExitSubjectRunSummary = {
  runId: string
  kind: string
  action: DataExitSubjectAction
  status: DataExitSubjectRunStatus
  tenantId: string
  organizationId: string | null
  originKey: string | null
  progressJobId: string | null
  requiresIndependentApproval: boolean
  appliedEffects: boolean
  archiveExpired: boolean
  retentionExpiresAt: string | null
  createdAt: string
  finishedAt: string | null
  errorCode: string | null
  retryable: boolean
}

/** @internal Minimal read model for linked Privacy requests. */
export type DataExitSubjectRunState = Pick<
  DataExitSubjectRunSummary,
  'tenantId' | 'organizationId' | 'runId' | 'action' | 'status' | 'retryable'
>

export type DataExitSubjectCapabilities = {
  available: boolean
  actions: Record<DataExitSubjectAction, boolean>
  requireTwoPersonErasureApproval: boolean
}

export type DataExitSubjectErrorCode =
  | 'forbidden'
  | 'scope_forbidden'
  | 'invalid_plan'
  | 'plan_expired'
  | 'plan_mismatch'
  | 'plan_blocked'
  | 'run_limit'
  | 'run_not_found'
  | 'erasure_runner_unavailable'
  | 'approval_forbidden'
  | 'approval_invalid'
  | 'retry_unavailable'
  | 'unknown_identifier_kind'
  | 'validation_failed'

const dataExitSubjectErrorBrand = Symbol.for('open-mercato.enterprise.data-exit.subject-error')

export function isDataExitSubjectError(error: unknown): error is DataExitSubjectError {
  return typeof error === 'object' && error !== null && dataExitSubjectErrorBrand in error
}

export class DataExitSubjectError extends Error {
  readonly code: DataExitSubjectErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(
    code: DataExitSubjectErrorCode,
    message?: string,
    status: number = defaultStatusForCode(code),
    details?: Record<string, unknown>,
  ) {
    super(message ?? code)
    Object.defineProperty(this, dataExitSubjectErrorBrand, { value: true })
    this.name = 'DataExitSubjectError'
    this.code = code
    this.status = status
    this.details = details
  }
}

function defaultStatusForCode(code: DataExitSubjectErrorCode): number {
  switch (code) {
    case 'forbidden':
    case 'scope_forbidden':
    case 'approval_forbidden':
      return 403
    case 'run_not_found':
      return 404
    case 'invalid_plan':
    case 'plan_expired':
    case 'plan_mismatch':
    case 'run_limit':
      return 409
    case 'plan_blocked':
    case 'unknown_identifier_kind':
    case 'approval_invalid':
    case 'retry_unavailable':
    case 'validation_failed':
      return 422
    case 'erasure_runner_unavailable':
      return 503
  }
}

/**
 * Optional erasure/anonymization delegate registered by `#11961` in `data_exit`
 * so `dataExitSubjectService` seamlessly supports `anonymize`, `hard_delete`,
 * independent approval, and incomplete-run retry without duplicating erasure code.
 */
export interface DataExitSubjectErasureDelegate {
  isTwoPersonApprovalRequired(scope: DataExitSubjectScope): Promise<boolean>
  previewErasure(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      action: 'anonymize' | 'hard_delete'
      subjects: DataExitSubjectTarget[]
    },
  ): Promise<DataExitSubjectPreviewResult>
  admitErasure(
    input: DataExitSubjectAdmitInput & { action: 'anonymize' | 'hard_delete' },
  ): Promise<{ run: DataExitSubjectRunSummary; created: boolean }>
  approveRun(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      runId: string
      approvalProof: string
    },
  ): Promise<DataExitSubjectRunSummary>
  retryRun(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      runId: string
    },
  ): Promise<DataExitSubjectRunSummary>
  verifyPlanReference?(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      planReference: string
      expectedAction?: 'anonymize' | 'hard_delete'
      subjects: DataExitSubjectTarget[]
    },
  ): Promise<DataExitSubjectPreviewResult>
  findRunByOriginKey?(
    actor: DataExitSubjectActor,
    scope: DataExitSubjectScope,
    originKey: string,
  ): Promise<DataExitSubjectRunSummary | null>
  getRunStatus?(
    actor: DataExitSubjectActor,
    scope: DataExitSubjectScope,
    runId: string,
  ): Promise<DataExitSubjectRunSummary | null>
}

export interface DataExitSubjectService {
  getCapabilities(scope: DataExitSubjectScope): Promise<DataExitSubjectCapabilities>
  resolveSubjects(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      identifiers: Array<{ kind: string; value: string }>
    },
  ): Promise<DataExitSubjectResolveResult>
  previewAction(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      action: DataExitSubjectAction
      subjects: DataExitSubjectTarget[]
    },
  ): Promise<DataExitSubjectPreviewResult>
  verifyPlanReference?(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      planReference: string
      expectedAction?: DataExitSubjectAction
      subjects: DataExitSubjectTarget[]
    },
  ): Promise<DataExitSubjectPreviewResult>
  admitAction(input: DataExitSubjectAdmitInput): Promise<{ run: DataExitSubjectRunSummary; created: boolean }>
  findRunByOriginKey(
    actor: DataExitSubjectActor,
    scope: DataExitSubjectScope,
    originKey: string,
  ): Promise<DataExitSubjectRunSummary | null>
  /** @internal */
  getRunStates?(
    actor: DataExitSubjectActor,
    runs: readonly (DataExitSubjectScope & { runId: string })[],
  ): Promise<DataExitSubjectRunState[]>
  getRunStatus(
    actor: DataExitSubjectActor,
    scope: DataExitSubjectScope,
    runId: string,
  ): Promise<DataExitSubjectRunSummary | null>
  approveRun(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      runId: string
      approvalProof: string
    },
  ): Promise<DataExitSubjectRunSummary>
  retryRun(
    actor: DataExitSubjectActor,
    input: {
      scope: DataExitSubjectScope
      runId: string
    },
  ): Promise<DataExitSubjectRunSummary>
}
