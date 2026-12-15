import { ApiError, ConnectionError, RateLimitError, ServerError } from '@mailkube/mailkube-node'
import type {
  ChannelAdapter,
  ChannelNativeContent,
  ConvertOutboundInput,
  GetMessageStatusInput,
  InboundMessage,
  MessageStatus,
  NormalizedInboundMessage,
  SendMessageInput,
  SendMessageResult,
  ValidateCredentialsInput,
  ValidateCredentialsResult,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import {
  emailAttachmentsFromMeta,
  emailHeadersFromMeta,
  headerOrUndefined,
  htmlToText,
  sanitizeHeaderValue,
  toAddressList,
} from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import { mailkubeCapabilities } from '../capabilities'
import { createMailkubeClient } from './client'
import { mailkubeCredentialsSchema } from './credentials'
import { OPERATOR_SENDER_ERROR, resolveMailkubeSender } from './sender'
import { validateMailkubeCredentials } from './validate-credentials'

function failed(error: string): SendMessageResult {
  return { externalMessageId: '', status: 'failed', error }
}

/**
 * Throttling, server errors and connection failures throw with `transient: true` so queued system
 * email retries them; Mailkube's 4xx answers repeat on retry, so they return `failed`.
 */
function sendFailure(error: unknown): SendMessageResult {
  const message =
    error instanceof ApiError
      ? `MAILKUBE_SEND_FAILED: ${error.statusCode} ${error.errorName}: ${error.message}`
      : `MAILKUBE_SEND_FAILED: ${String(error)}`
  if (error instanceof RateLimitError || error instanceof ServerError || error instanceof ConnectionError) {
    throw Object.assign(new Error(message), {
      transient: true,
      ...(error instanceof ApiError ? { status: error.statusCode } : {}),
    })
  }
  return failed(message)
}

class MailkubeChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'mailkube'
  readonly channelType = 'email'
  readonly channelScope = 'tenant' as const
  readonly capabilities = mailkubeCapabilities

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const credentials = mailkubeCredentialsSchema.parse(input.credentials)
    const meta = (input.metadata ?? {}) as Record<string, unknown>
    // The hub's test-send route passes the operator's raw `to` string rather than a list.
    const to = toAddressList(meta.to).map(sanitizeHeaderValue)
    if (to.length === 0) return failed('[internal] Email send requires at least one recipient')
    const subject = headerOrUndefined(meta.subject)
    if (!subject) return failed('[internal] Email send requires a subject')
    const from = resolveMailkubeSender(credentials, headerOrUndefined(meta.from))
    if (!from) return failed(OPERATOR_SENDER_ERROR)

    const replyTo = headerOrUndefined(meta.replyTo)
    const attachments = emailAttachmentsFromMeta(meta.attachments)
    const headers = emailHeadersFromMeta(meta.headers)
    const body = input.content.html
      ? { html: input.content.html, ...(input.content.text ? { text: input.content.text } : {}) }
      : { text: input.content.text ?? '' }
    try {
      const email = await createMailkubeClient(credentials.apiKey).emails.send({
        from,
        to,
        subject,
        ...body,
        ...(replyTo ? { replyTo } : {}),
        ...(attachments ? { attachments } : {}),
        ...(headers ? { headers } : {}),
      })
      return {
        externalMessageId: email.id,
        conversationId: input.conversationId,
        status: 'sent',
        ...(email.messageId ? { metadata: { messageId: email.messageId } } : {}),
      }
    } catch (error) {
      return sendFailure(error)
    }
  }

  async validateCredentials(input: ValidateCredentialsInput): Promise<ValidateCredentialsResult> {
    return validateMailkubeCredentials(input.credentials)
  }

  async verifyWebhook(_input: VerifyWebhookInput): Promise<InboundMessage> {
    return { raw: {}, eventType: 'other', metadata: { reason: 'mailkube-system-email-outbound-only' } }
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    return { status: 'sent' }
  }

  async normalizeInbound(_raw: InboundMessage): Promise<NormalizedInboundMessage> {
    throw new Error('[internal] Mailkube system email adapter is outbound-only')
  }

  async convertOutbound(input: ConvertOutboundInput): Promise<ChannelNativeContent> {
    const meta = (input.channelMetadata ?? {}) as Record<string, unknown>
    const to = toAddressList(meta.to).map(sanitizeHeaderValue)
    const subject = headerOrUndefined(meta.subject)
    const html = input.bodyFormat === 'html' ? input.body : undefined
    const text = input.bodyFormat === 'html' ? htmlToText(input.body) : input.body
    return {
      content: {
        text,
        html,
        bodyFormat: input.bodyFormat,
      },
      metadata: {
        to,
        subject,
        from: headerOrUndefined(meta.from),
        replyTo: headerOrUndefined(meta.replyTo),
        attachments: emailAttachmentsFromMeta(meta.attachments),
        headers: emailHeadersFromMeta(meta.headers),
      },
    }
  }
}

const adapter = new MailkubeChannelAdapter()

export function getMailkubeChannelAdapter(): ChannelAdapter {
  return adapter
}
