import type { EntityManager } from '@mikro-orm/postgresql'

export const MESSAGE_COMPOSER_UPLOAD_PREFIX = 'messages-composer:'
export const MAILBOX_ATTACHMENT_COUNT_LIMIT = 10
/**
 * `Message.sourceEntityType` sentinel written by `communication_channels` for
 * messages composed via `sendAsUser`. Shared here so optional consumers such
 * as `customers` can check the sentinel without coupling to `messages`.
 */
export const SEND_AS_USER_SOURCE_ENTITY_TYPE = 'communication_channels.send_as_user'

export function isMessageComposerUploadRecordId(recordId: unknown): recordId is string {
  return typeof recordId === 'string' && recordId.length <= 200
    && recordId.startsWith(MESSAGE_COMPOSER_UPLOAD_PREFIX)
    && /^[a-z0-9-]+$/i.test(recordId.slice(MESSAGE_COMPOSER_UPLOAD_PREFIX.length))
}

export type MailboxComposePayload = {
  messageType?: string
  objects?: Array<{
    entityModule: string
    entityType: string
    entityId: string
    actionRequired?: boolean
    actionType?: string
    actionLabel?: string
  }>
  uploads?: { recordId: string; attachmentIds?: string[] }
}
export type MailboxComposeTransaction = {
  persistMailboxDelivery?: (
    em: EntityManager,
    message: { messageId: string; threadId: string },
  ) => Promise<void>
}

/**
 * Optional runtime-context hook for `messages.messages.compose`: runs first
 * inside the compose transaction, before anything is written. Throwing aborts
 * the compose, so a caller can bind its own precondition (a lock and a version
 * check) to the same transaction as the message write.
 */
export type ComposeTransactionGuard = {
  composeTransactionGuard?: (em: EntityManager) => Promise<void>
}
