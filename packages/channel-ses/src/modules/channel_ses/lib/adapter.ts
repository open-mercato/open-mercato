import { outboundStatusHints } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import { resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2'
import nodemailer from 'nodemailer'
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
  htmlToText,
  sanitizeHeaderValue,
  stringOrUndefined,
  toAddressList,
} from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import { sesCapabilities } from '../capabilities'
import {
  SES_SERVER_IDENTITY_DISABLED_MESSAGE,
  isSesServerIdentityAllowed,
  sesCredentialsSchema,
} from './credentials'
import { validateSesCredentials } from './validate-credentials'

type SesAttachment = {
  filename: string
  content: string
  encoding: 'base64'
  contentType?: string
}

type SesSendInfo = {
  messageId?: string
  response?: string
}

type SesTransportOptions = {
  SES: {
    sesClient: SESv2Client
    SendEmailCommand: typeof SendEmailCommand
  }
}

type SesMailOptions = Parameters<ReturnType<typeof nodemailer.createTransport>['sendMail']>[0] & {
  ses?: {
    ConfigurationSetName?: string
  }
}

function headerOrUndefined(value: unknown): string | undefined {
  const text = stringOrUndefined(value)
  return text === undefined ? undefined : sanitizeHeaderValue(text)
}

function attachmentsFromMeta(value: unknown): SesAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const attachments = value.flatMap((item): SesAttachment[] => {
    if (!item || typeof item !== 'object') return []
    const record = item as Record<string, unknown>
    const filename = stringOrUndefined(record.filename)
    const content = stringOrUndefined(record.content)
    if (!filename || !content) return []
    const contentType = stringOrUndefined(record.contentType)
    return [{
      filename,
      content,
      encoding: 'base64',
      ...(contentType ? { contentType } : {}),
    }]
  })
  return attachments.length ? attachments : undefined
}

class SesChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'ses'
  readonly channelType = 'email'
  readonly channelScope = 'tenant' as const
  readonly capabilities = sesCapabilities

  async validateCredentials(input: ValidateCredentialsInput): Promise<ValidateCredentialsResult> {
    return validateSesCredentials(input.credentials)
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    if (!isSesServerIdentityAllowed()) {
      return {
        externalMessageId: '',
        status: 'failed',
        error: `[internal] ${SES_SERVER_IDENTITY_DISABLED_MESSAGE}`,
        transient: false,
      }
    }

    const parsedCredentials = sesCredentialsSchema.safeParse(input.credentials ?? {})
    if (!parsedCredentials.success) {
      return {
        externalMessageId: '',
        status: 'failed',
        error: `[internal] Amazon SES credentials invalid: ${parsedCredentials.error.issues[0]?.message ?? 'unknown validation error'}`,
        transient: false,
      }
    }
    const credentials = parsedCredentials.data
    const meta = (input.metadata ?? {}) as Record<string, unknown>
    const to = toAddressList(meta.to).map(sanitizeHeaderValue)
    if (to.length === 0) {
      return { externalMessageId: '', status: 'failed', error: '[internal] Email send requires at least one recipient' }
    }
    const subject = headerOrUndefined(meta.subject)
    if (!subject) {
      return { externalMessageId: '', status: 'failed', error: '[internal] Email send requires a subject' }
    }

    const operatorFrom = sesCredentialsSchema.shape.fromAddress.safeParse(resolveDefaultEmailFromAddress())
    if (!operatorFrom.success) {
      return { externalMessageId: '', status: 'failed', error: '[internal] Operator email sender is not configured or invalid' }
    }
    const from = operatorFrom.data

    const replyTo = headerOrUndefined(meta.replyTo)
    const sesClient = new SESv2Client({ region: credentials.region })
    if (input.signal && typeof sesClient.send === 'function') {
      const originalSend = sesClient.send.bind(sesClient)
      ;(sesClient as { send: (...args: unknown[]) => unknown }).send = (command: unknown, optionsOrCb?: unknown, cb?: unknown) => {
        if (typeof optionsOrCb === 'function') {
          return (originalSend as (cmd: unknown, opts: unknown, callback: unknown) => unknown)(
            command,
            { abortSignal: input.signal },
            optionsOrCb,
          )
        }
        const mergedOptions = {
          ...(optionsOrCb && typeof optionsOrCb === 'object' ? (optionsOrCb as Record<string, unknown>) : {}),
          abortSignal: (optionsOrCb as { abortSignal?: AbortSignal } | undefined)?.abortSignal ?? input.signal,
        }
        return cb !== undefined
          ? (originalSend as (cmd: unknown, opts: unknown, callback: unknown) => unknown)(command, mergedOptions, cb)
          : (originalSend as (cmd: unknown, opts: unknown) => unknown)(command, mergedOptions)
      }
    }
    const transporter = nodemailer.createTransport({
      SES: { sesClient, SendEmailCommand },
    } as Parameters<typeof nodemailer.createTransport>[0] & SesTransportOptions)
    const configurationSetName = stringOrUndefined(credentials.configurationSetName)
    const options: SesMailOptions = {
      from,
      to,
      subject,
      ...(input.content.text ? { text: input.content.text } : {}),
      ...(input.content.html ? { html: input.content.html } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(attachmentsFromMeta(meta.attachments)?.length ? { attachments: attachmentsFromMeta(meta.attachments) } : {}),
      ...(configurationSetName ? { ses: { ConfigurationSetName: configurationSetName } } : {}),
    }

    try {
      const info = await transporter.sendMail(options) as SesSendInfo
      return {
        externalMessageId: info.messageId || `ses:${Date.now()}`,
        conversationId: input.conversationId,
        status: 'sent',
        metadata: info.response ? { response: info.response } : undefined,
      }
    } catch (error) {
      if (input.signal?.aborted) {
        throw input.signal.reason instanceof Error ? input.signal.reason : error
      }
      const message = error instanceof Error ? error.message : 'Unknown error'
      const metadata = error && typeof error === 'object' && '$metadata' in error ? error.$metadata : undefined
      const status = metadata && typeof metadata === 'object' && 'httpStatusCode' in metadata ? metadata.httpStatusCode : undefined
      return { externalMessageId: '', status: 'failed', error: `SES_SEND_FAILED: ${message}`, ...outboundStatusHints(status) }
    } finally {
      if (typeof sesClient.destroy === 'function') {
        sesClient.destroy()
      }
    }
  }

  async verifyWebhook(_input: VerifyWebhookInput): Promise<InboundMessage> {
    return { raw: {}, eventType: 'other', metadata: { reason: 'ses-system-email-outbound-only' } }
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    return { status: 'sent' }
  }

  async normalizeInbound(_raw: InboundMessage): Promise<NormalizedInboundMessage> {
    throw new Error('[internal] Amazon SES system email adapter is outbound-only')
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
        attachments: attachmentsFromMeta(meta.attachments),
      },
    }
  }
}

const adapter = new SesChannelAdapter()

export function getSesChannelAdapter(): ChannelAdapter {
  return adapter
}
