export type PrivacyErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'scope_forbidden'
  | 'not_found'
  | 'validation_failed'
  | 'optimistic_lock_conflict'
  | 'idempotency_conflict'
  | 'case_frozen'
  | 'already_closed'
  | 'unverified_subject'
  | 'action_not_allowed'
  | 'destructive_already_applied'
  | 'active_action_exists'
  | 'review_token_invalid'
  | 'review_token_expired'
  | 'confirmation_phrase_mismatch'
  | 'plan_expired'
  | 'plan_mismatch'
  | 'plan_blocked'
  | 'data_exit_unavailable'
  | 'erasure_runner_unavailable'
  | 'run_limit'
  | 'cannot_close_active_run'
  | 'response_requires_completed_run'
  | 'delivery_not_expired'
  | 'rate_limited'
  | 'origin_mismatch'
  | 'payload_too_large'
  | 'approval_forbidden'
  | 'approval_invalid'
  | 'retry_unavailable'
  | 'received_at_future'
  | 'operation_in_progress'
  | 'tenant_purge_in_progress'
  | 'tenant_ineligible'
  | 'scheduler_unavailable'
  | 'configs_unavailable'

const privacyRequestErrorBrand = Symbol.for('open-mercato.enterprise.privacy.request-error')

export function isPrivacyRequestError(error: unknown): error is PrivacyRequestError {
  return typeof error === 'object' && error !== null && privacyRequestErrorBrand in error
}

export class PrivacyRequestError extends Error {
  readonly code: PrivacyErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(
    code: PrivacyErrorCode,
    message?: string,
    status: number = defaultStatus(code),
    details?: Record<string, unknown>,
  ) {
    super(message ?? code)
    Object.defineProperty(this, privacyRequestErrorBrand, { value: true })
    this.name = 'PrivacyRequestError'
    this.code = code
    this.status = status
    this.details = details
  }
}

function defaultStatus(code: PrivacyErrorCode): number {
  switch (code) {
    case 'unauthorized':
      return 401
    case 'forbidden':
    case 'scope_forbidden':
    case 'origin_mismatch':
    case 'approval_forbidden':
      return 403
    case 'not_found':
      return 404
    case 'payload_too_large':
      return 413
    case 'optimistic_lock_conflict':
    case 'idempotency_conflict':
    case 'case_frozen':
    case 'already_closed':
    case 'destructive_already_applied':
    case 'active_action_exists':
    case 'review_token_invalid':
    case 'review_token_expired':
    case 'plan_expired':
    case 'plan_mismatch':
    case 'run_limit':
    case 'cannot_close_active_run':
    case 'delivery_not_expired':
    case 'operation_in_progress':
    case 'tenant_purge_in_progress':
      return 409
    case 'validation_failed':
    case 'unverified_subject':
    case 'action_not_allowed':
    case 'confirmation_phrase_mismatch':
    case 'plan_blocked':
    case 'response_requires_completed_run':
    case 'approval_invalid':
    case 'retry_unavailable':
    case 'received_at_future':
    case 'tenant_ineligible':
      return 422
    case 'rate_limited':
      return 429
    case 'data_exit_unavailable':
    case 'erasure_runner_unavailable':
    case 'scheduler_unavailable':
    case 'configs_unavailable':
      return 503
  }
}

export const PRIVACY_ERROR_MESSAGES: Record<PrivacyErrorCode, string> = {
  unauthorized: 'Authentication is required.',
  forbidden: 'You do not have permission to perform this privacy request action.',
  scope_forbidden: 'You do not have access to the requested tenant or organization scope.',
  not_found: 'The privacy request was not found.',
  validation_failed: 'Check the request input and try again.',
  optimistic_lock_conflict: 'This privacy request was updated by someone else. Refresh and review again.',
  idempotency_conflict: 'This idempotency key was already used with a different request payload.',
  case_frozen: 'This request cannot be modified while an execution handoff or linked run is active.',
  already_closed: 'This privacy request is already closed.',
  unverified_subject: 'Verify the data subject in scope before previewing or queuing an action.',
  action_not_allowed: 'The selected action is not permitted for this requested right.',
  destructive_already_applied: 'A destructive action has already been applied to this privacy request.',
  active_action_exists: 'Another action attempt is already active for this privacy request.',
  review_token_invalid: 'The confirmation token is invalid, already used, or does not match the current operator or request version.',
  review_token_expired: 'The review confirmation has expired. Review the impact again before confirming.',
  confirmation_phrase_mismatch: 'Enter the exact confirmation phrase shown in the dialog.',
  plan_expired: 'The Data Exit preview plan has expired. Run preview again.',
  plan_mismatch: 'The Data Exit plan no longer matches the verified subject or scope. Run preview again.',
  plan_blocked: 'Data Exit reported blockers preventing this action.',
  data_exit_unavailable: 'Data Exit subject service is not available in this deployment.',
  erasure_runner_unavailable: 'Data Exit anonymization and erasure runner is not installed in this deployment.',
  run_limit: 'Another Data Exit run is already active for this scope. Wait for it to finish and retry.',
  cannot_close_active_run: 'Cannot close this case while an execution is active, pending approval, or has applied effects.',
  response_requires_completed_run: 'Recording a delivered response requires a completed Data Exit run.',
  delivery_not_expired: 'An export replacement can only be opened after the completed archive expires without a recorded response.',
  rate_limited: 'Too many privacy requests. Wait a moment and try again.',
  origin_mismatch: 'Request origin verification failed.',
  payload_too_large: 'Request body is too large.',
  approval_forbidden: 'You do not have permission to approve this Data Exit run.',
  approval_invalid: 'The approval proof or target run is invalid.',
  retry_unavailable: 'Only incomplete retryable runs can be retried.',
  received_at_future: 'Received date cannot be in the future.',
  operation_in_progress: 'Another privacy governance operation of this kind is already active for this tenant.',
  tenant_purge_in_progress: 'Cannot restore or modify this tenant while a tenant purge is active or incomplete.',
  tenant_ineligible: 'The target tenant is not eligible for this privacy governance operation.',
  scheduler_unavailable: 'The scheduler service is not available in this deployment.',
  configs_unavailable: 'The configuration service is not available in this deployment.',
}
