import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isMessageComposerUploadRecordId, type MailboxComposePayload } from '@open-mercato/shared/modules/messages/compose-payload'
import { renderMarkdownEmailBody } from './markdownEmailBody'

/**
 * Routing a compose through an employee's own connected mailbox (#6258).
 *
 * `communication_channels` owns every row inbound threading matches on
 * (`ExternalConversation`, `ChannelThreadMapping`, the outbound
 * `MessageChannelLink`), and its `sendAsUser` facade writes all of them around
 * the same `messages.messages.compose` command this route would call directly.
 * So the mailbox path delegates rather than reproducing those writes.
 *
 * The dependency is soft in the sanctioned direction: `messages` is the optional
 * consumer and owns the glue, `communication_channels` knows nothing about the
 * composer.
 */

type ContainerLike = { resolve: <T = unknown>(name: string) => T }

export type ComposeSenderActor = {
  userId: string
  tenantId: string
  organizationId: string | null
  auth?: unknown
}

export type ComposeSenderResult =
  | { ok: true; messageId: string; threadId: string; deliveryEnqueueStatus?: 'unconfirmed' }
  | {
      ok: false
      status: number
      error: string
      fieldErrors: Record<string, string>
      code?: string
      reasonCode?: string
      recipients?: unknown[]
      headers?: Record<string, string>
    }

type SendAsUserResult =
  | (Extract<ComposeSenderResult, { ok: true }> & { channelId: string; providerKey: string })
  | {
      ok: false
      status: number
      error: string
      fieldErrors?: Record<string, string>
      code?: string
      reasonCode?: string
      recipients?: unknown[]
      headers?: Record<string, string>
    }

type DraftDelivery = {
  em: EntityManager
  messageId: string
  threadId: string
}

type SendAsUserService = (
  container: ContainerLike,
  actor: { userId: string; tenantId: string; organizationId: string | null; auth?: unknown },
  input: {
    userChannelId: string
    to: string[]
    subject: string
    body: { plain?: string; html?: string; bodyFormat?: 'text' | 'markdown' }
    parentMessageId?: string
    channelMetadata?: Record<string, unknown>
    composerPayload?: MailboxComposePayload
  },
  options?: { draft?: DraftDelivery },
) => Promise<SendAsUserResult>

/** The composer field the selector renders, so a failure lands on that control. */
export const COMPOSE_SENDER_FIELD = 'senderChannelId'

export function tryResolveSendAsUserService(
  container: ContainerLike,
): SendAsUserService | undefined {
  try {
    return container.resolve<SendAsUserService>('communicationChannelsSendAsUser')
  } catch {
    return undefined
  }
}

export type ComposeSenderRequest = {
  senderChannelId?: string
  visibility?: string | null
  type?: string
  externalEmail?: string
  subject?: string
  body?: string
  bodyFormat?: string
  isDraft?: boolean
  parentMessageId?: string
  attachmentIds?: string[]
  attachmentRecordId?: string
  objects?: MailboxComposePayload['objects']
}

/** Whether this compose asked to be routed through one of the caller's mailboxes. */
export function requiresSenderDelegation(input: ComposeSenderRequest): boolean {
  return Boolean(input.senderChannelId) && input.isDraft !== true
}

/**
 * Compose the hub payload's body.
 *
 * A markdown compose is rendered to HTML with the same renderer the platform
 * email path uses, and the markdown source rides along as the plain-text
 * alternative. Passing markdown through as `plain` alone would deliver the raw
 * markup — asterisks and pipes — to the client. `bodyFormat` rides along
 * unchanged so the hub persists the in-app copy with the same format the
 * platform path would have used, instead of always storing it as `'text'`
 * (which would render the raw markdown source in the sender's own Sent view).
 */
export async function buildSenderBody(
  body: string,
  bodyFormat: string | undefined,
): Promise<{ plain?: string; html?: string; bodyFormat?: 'text' | 'markdown' }> {
  const format = bodyFormat === 'markdown' ? 'markdown' as const : 'text' as const
  if (format !== 'markdown' || !body.trim()) return { plain: body, bodyFormat: format }
  return { plain: body, html: await renderMarkdownEmailBody(body), bodyFormat: format }
}

/**
 * Send through the caller's mailbox, or explain why it cannot be done.
 *
 * Every failure carries a field error on the selector rather than a bare
 * message, so the composer renders it next to the control the user chose.
 */
export async function delegateComposeToSender(
  container: ContainerLike,
  actor: ComposeSenderActor,
  input: ComposeSenderRequest,
  draft?: DraftDelivery,
): Promise<ComposeSenderResult> {
  const senderChannelId = input.senderChannelId as string
  const { t } = await resolveTranslations()
  const fail = (status: number, error: string): ComposeSenderResult => ({
    ok: false,
    status,
    error,
    fieldErrors: { [COMPOSE_SENDER_FIELD]: error },
  })

  if (input.visibility !== 'public' || !input.externalEmail) {
    return fail(
      422,
      t(
        'messages.errors.senderRequiresExternalRecipient',
        'A sender mailbox can only be used for a message addressed to an external recipient.',
      ),
    )
  }
  const hasAttachments = Boolean(input.attachmentIds?.length || input.attachmentRecordId)
  const uploadRecordId = input.attachmentRecordId
  if (draft && (hasAttachments || input.objects?.length)) {
    return fail(
      422,
      t(
        'messages.errors.senderPayloadUnsupported',
        'Sending from your own mailbox does not support attachments or linked records yet.',
      ),
    )
  }
  if (hasAttachments && (!uploadRecordId || !isMessageComposerUploadRecordId(uploadRecordId))) {
    return fail(
      422,
      t(
        'communication_channels.errors.attachments.notFound',
        'One of the attached files is not available.',
      ),
    )
  }

  const sendAsUser = tryResolveSendAsUserService(container)
  if (!sendAsUser) {
    return fail(
      422,
      t('messages.errors.senderUnavailable', 'Sending from your own mailbox is not available.'),
    )
  }

  const sendInput = {
    userChannelId: senderChannelId,
    to: [input.externalEmail],
    subject: input.subject ?? '',
    body: await buildSenderBody(input.body ?? '', input.bodyFormat),
    parentMessageId: input.parentMessageId,
    ...(hasAttachments || input.objects?.length
      ? {
          composerPayload: {
            messageType: input.type,
            objects: input.objects,
            uploads: uploadRecordId ? { recordId: uploadRecordId, attachmentIds: input.attachmentIds } : undefined,
          },
        }
      : {}),
  }
  const result = draft
    ? await sendAsUser(container, actor, sendInput, { draft })
    : await sendAsUser(container, actor, sendInput)

  if (result.ok) {
    return {
      ok: true,
      messageId: result.messageId,
      threadId: result.threadId,
      ...(result.deliveryEnqueueStatus ? { deliveryEnqueueStatus: result.deliveryEnqueueStatus } : {}),
    }
  }

  if (draft && result.status === 503) {
    return fail(503, t('messages.errors.senderUnavailable', 'Sending from your own mailbox is not available.'))
  }

  const fieldMessage = Object.values(result.fieldErrors ?? {})[0] ?? result.error
  return {
    ok: false,
    status: result.status,
    error: result.error,
    fieldErrors: { [COMPOSE_SENDER_FIELD]: fieldMessage },
    ...(result.code ? { code: result.code } : {}),
    ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
    ...(result.recipients ? { recipients: result.recipients } : {}),
    ...(result.headers ? { headers: result.headers } : {}),
  }
}
