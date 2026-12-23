import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const TOOL_FEATURES_DENIED_MESSAGE_FALLBACK = "Caller lacks one of the tool's required features: {features}"
const ATTACHMENT_TRANSFER_DENIED_MESSAGE_FALLBACK = 'You cannot move one or more of these attachments.'
const ATTACHMENT_ACCESS_DENIED_MESSAGE_FALLBACK = 'You do not have access to one or more of these attachments.'

export interface PendingActionReconcileValidationMessages {
  idUuid: string
  invalidOutcome: string
  auditVerifiedRequired: string
  reasonMax: string
  recordIdEmpty: string
  recordIdMax: string
  commandNameEmpty: string
  commandNameMax: string
  appliedOnlyFields: string
  unrecognizedKeys: string
}

/**
 * Localized message for the `tool_features_denied` refusal, shared by the
 * confirm re-check and the executor so both paths answer in the caller's
 * locale. The stable `code` stays on the envelope for programmatic clients.
 */
export async function resolveToolFeaturesDeniedMessage(requiredFeatures: string[]): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('ai_assistant.errors.toolFeaturesDenied', TOOL_FEATURES_DENIED_MESSAGE_FALLBACK, {
    features: requiredFeatures.join(', '),
  })
}

export async function resolveAttachmentTransferDeniedMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('ai_assistant.errors.attachmentTransferDenied', ATTACHMENT_TRANSFER_DENIED_MESSAGE_FALLBACK)
}

export async function resolveAttachmentAccessDeniedMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('ai_assistant.errors.attachmentAccessDenied', ATTACHMENT_ACCESS_DENIED_MESSAGE_FALLBACK)
}

export async function resolvePendingActionAlreadyResolvedMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('ai_assistant.chat.mutation_cards.confirmation.invalidStatusBody')
}

export async function resolvePendingActionNotFoundMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.pending_action_not_found',
    'This action no longer exists or you no longer have access to it.',
  )
}

export async function resolvePendingActionExpiredMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.expired',
    'This action expired before it was decided.',
  )
}

export async function resolvePendingActionExecutionFailedMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.execution_failed',
    'The action was approved but failed while running.',
  )
}

export async function resolvePendingActionUnauthenticatedMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate('ai_assistant.pendingActions.errors.unauthenticated', 'Unauthorized')
}

export async function resolvePendingActionApiKeyCannotDecideMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.api_key_cannot_decide',
    'Pending actions are decided by a signed-in user, not an API key.',
  )
}

export async function resolvePendingActionInvalidIdMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.invalid_action_id',
    'Invalid pending action id.',
  )
}

export async function resolvePendingActionInvalidJsonBodyMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.invalid_json_body',
    'Invalid JSON body.',
  )
}

export async function resolvePendingActionInvalidReconcileBodyMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.invalid_reconcile_body',
    'Invalid reconcile body.',
  )
}

export async function resolvePendingActionMissingFeatureMessage(feature: string): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.missing_required_feature',
    'Caller lacks required feature "{feature}".',
    { feature },
  )
}

export async function resolvePendingActionReconcileInternalErrorMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.reconcile_internal_error',
    'Failed to reconcile pending action.',
  )
}

export async function resolvePendingActionAuditVerificationRequiredMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.audit_verification_required',
    'Confirm that you verified the target system audit records before reconciling.',
  )
}

export async function resolvePendingActionReconcileInvalidStatusMessage(status: string): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.reconcile_invalid_status',
    'Pending action is in status "{status}" and cannot be reconciled as executing.',
    { status },
  )
}

export async function resolvePendingActionExecutionNotStaleDetailMessage(seconds: number): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.execution_not_stale_detail',
    'Pending action has not exceeded the {seconds}s staleness window before reconciliation.',
    { seconds: String(seconds) },
  )
}

export async function resolvePendingActionExecutionStillActiveMessage(): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.execution_still_active',
    'This action is still actively executing and cannot be reconciled until execution finishes.',
  )
}

export async function resolvePendingActionAlreadyInStatusMessage(status: string): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(
    'ai_assistant.pendingActions.errors.already_in_status',
    'Pending action is already in status "{status}".',
    { status },
  )
}

export async function resolvePendingActionReconcileValidationMessages(): Promise<PendingActionReconcileValidationMessages> {
  const { translate } = await resolveTranslations()
  return {
    idUuid: translate(
      'ai_assistant.pendingActions.errors.validation_id_uuid',
      'Pending action ID must be a valid UUID.',
    ),
    invalidOutcome: translate(
      'ai_assistant.pendingActions.errors.validation_invalid_outcome',
      'Outcome must be "applied" or "not_applied".',
    ),
    auditVerifiedRequired: translate(
      'ai_assistant.pendingActions.errors.audit_verification_required',
      'Confirm that you verified the target system audit records before reconciling.',
    ),
    reasonMax: translate(
      'ai_assistant.pendingActions.errors.validation_reason_max',
      'Audit note must be at most 500 characters.',
    ),
    recordIdEmpty: translate(
      'ai_assistant.pendingActions.errors.validation_record_id_empty',
      'Record ID must not be empty.',
    ),
    recordIdMax: translate(
      'ai_assistant.pendingActions.errors.validation_record_id_max',
      'Record ID must be at most 256 characters.',
    ),
    commandNameEmpty: translate(
      'ai_assistant.pendingActions.errors.validation_command_name_empty',
      'Command name must not be empty.',
    ),
    commandNameMax: translate(
      'ai_assistant.pendingActions.errors.validation_command_name_max',
      'Command name must be at most 256 characters.',
    ),
    appliedOnlyFields: translate(
      'ai_assistant.pendingActions.errors.validation_applied_only_fields',
      'Record ID and command name may only be supplied when outcome is "applied".',
    ),
    unrecognizedKeys: translate(
      'ai_assistant.pendingActions.errors.validation_unrecognized_keys',
      'Unexpected field in request body.',
    ),
  }
}
