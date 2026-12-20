import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const TOOL_FEATURES_DENIED_MESSAGE_FALLBACK = "Caller lacks one of the tool's required features: {features}"
const ATTACHMENT_TRANSFER_DENIED_MESSAGE_FALLBACK = 'You cannot move one or more of these attachments.'
const ATTACHMENT_ACCESS_DENIED_MESSAGE_FALLBACK = 'You do not have access to one or more of these attachments.'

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
