import { promises as fs } from 'fs'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { sendEmail, sendEmailWithResult, type EmailSendResult } from '@open-mercato/shared/lib/email/send'
import { resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import type { Message, MessageObject } from '../data/entities'
import { MessageAccessToken } from '../data/entities'
import MessageEmail from '../emails/MessageEmail'
import { StorageDriverFactory } from '../../attachments/lib/drivers'
import { resolveAttachmentAbsolutePath } from '../../attachments/lib/storage'
import { generateAuthToken, hashAuthToken } from '../../auth/lib/tokenHash'
import type { MessageEmailAttachment } from './attachments'
import { renderMarkdownEmailBody } from './markdownEmailBody'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('messages').child({ component: 'email-sender' })

const ACCESS_TOKEN_EXPIRY_HOURS = 24 * 7
const MAX_EMAIL_ATTACHMENTS = 10
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024

export type SenderIdentity = {
  name: string | null
  email: string | null
}

function logDebug(message: string, details?: Record<string, unknown>) {
  logger.debug(message, details)
}

function resolveAppUrl(): string | null {
  const raw = process.env.APP_URL?.trim()
  if (!raw) return null
  return raw.replace(/\/$/, '')
}

function buildSenderLabel(sender: SenderIdentity): string {
  const name = sender.name?.trim()
  if (name) return name
  const email = sender.email?.trim()
  if (email) return email
  return 'System'
}

function resolveObjectLabels(objects: MessageObject[]): string[] {
  return objects.map((item) => `${item.entityModule}.${item.entityType} (${item.entityId})`)
}

type EmailAttachment = {
  filename: string
  content: string
  contentType?: string
}

type AttachmentReadOptions = {
  em?: EntityManager
  storageDriverFactory?: StorageDriverFactory | null
  scope?: { tenantId: string; organizationId: string }
}

async function readMessageAttachmentBuffer(
  attachment: MessageEmailAttachment,
  options: AttachmentReadOptions,
): Promise<Buffer> {
  const driverKey = attachment.storageDriver?.trim()
  const isRemoteDriver = Boolean(driverKey && driverKey !== 'local' && driverKey !== 'legacyPublic')
  let factory: StorageDriverFactory | null = options.storageDriverFactory ?? (options.em ? new StorageDriverFactory(options.em) : null)
  let containerToDispose: { dispose?: () => Promise<void> | void } | null = null

  try {
    if (!factory && isRemoteDriver) {
      const container = await createRequestContainer()
      containerToDispose = container as { dispose?: () => Promise<void> | void }
      const resolved = container.resolve('storageDriverFactory') as StorageDriverFactory | null
      if (resolved) {
        factory = resolved
      } else {
        const em = container.resolve('em') as EntityManager | null
        if (em) factory = new StorageDriverFactory(em)
      }
    }

    if (factory) {
      const driver = typeof factory.resolveForAttachmentRecord === 'function'
        ? await factory.resolveForAttachmentRecord(
            { partitionCode: attachment.partitionCode, storageDriver: attachment.storageDriver },
            options.scope,
          )
        : await factory.resolveForPartition(attachment.partitionCode, options.scope)
      const { buffer } = await driver.read(attachment.partitionCode, attachment.storagePath)
      return buffer
    }

    if (isRemoteDriver) {
      throw new Error(`Unable to resolve storage driver factory for remote attachment driver "${driverKey}"`)
    }

    const absolutePath = resolveAttachmentAbsolutePath(
      attachment.partitionCode,
      attachment.storagePath,
      attachment.storageDriver,
    )
    return await fs.readFile(absolutePath)
  } finally {
    if (containerToDispose && typeof containerToDispose.dispose === 'function') {
      await Promise.resolve(containerToDispose.dispose()).catch(() => undefined)
    }
  }
}

async function mapAttachmentsForEmail(
  messageId: string,
  attachments: MessageEmailAttachment[],
  options: AttachmentReadOptions = {},
): Promise<EmailAttachment[]> {
  const emailAttachments: EmailAttachment[] = []
  let totalBytes = 0

  for (const attachment of attachments.slice(0, MAX_EMAIL_ATTACHMENTS)) {
    let buffer: Buffer
    try {
      buffer = await readMessageAttachmentBuffer(attachment, options)
    } catch (error) {
      logDebug('Attachment skipped: file read failed', {
        messageId,
        fileName: attachment.fileName,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }

    if ((totalBytes + buffer.length) > MAX_TOTAL_ATTACHMENT_BYTES) {
      logDebug('Attachment skipped: total size limit exceeded', {
        messageId,
        fileName: attachment.fileName,
        nextTotalBytes: totalBytes + buffer.length,
      })
      continue
    }

    totalBytes += buffer.length
    emailAttachments.push({
      filename: attachment.fileName,
      content: buffer.toString('base64'),
      contentType: attachment.mimeType || undefined,
    })
  }

  return emailAttachments
}

async function buildEmailBodyHtml(message: Message): Promise<string | undefined> {
  if (message.bodyFormat !== 'markdown') return undefined
  if (!message.body) return undefined
  return renderMarkdownEmailBody(message.body)
}

async function buildEmailCopy(sentAt: Date) {
  const dict = await loadDictionary(defaultLocale)
  const t = createFallbackTranslator(dict)
  return {
    preview: t('messages.email.preview', 'You received a message in Open Mercato'),
    heading: t('messages.email.heading', 'New message'),
    from: t('messages.email.from', 'From'),
    sentAt: t('messages.email.sentAt', 'Sent'),
    sentAtLabel: sentAt.toISOString(),
    viewCta: t('messages.email.viewCta', 'View message'),
    attachmentsLabel: t('messages.email.attachments', 'Attachments'),
    objectsLabel: t('messages.email.objects', 'Related records'),
    footer: t('messages.email.footer', 'Open Mercato messages'),
  }
}

export async function createMessageAccessToken(
  em: EntityManager,
  messageId: string,
  recipientUserId: string,
): Promise<string> {
  const rawToken = generateAuthToken()
  const expiresAt = new Date(Date.now() + ACCESS_TOKEN_EXPIRY_HOURS * 60 * 60 * 1000)
  const record = em.create(MessageAccessToken, {
    messageId,
    recipientUserId,
    token: hashAuthToken(rawToken),
    expiresAt,
    useCount: 0,
  })
  await em.persist(record).flush()
  logDebug('Created access token', {
    messageId,
    recipientUserId,
    expiresAt: expiresAt.toISOString(),
  })
  return rawToken
}

export async function sendMessageEmailToRecipient(params: {
  em: EntityManager
  message: Message
  recipientUserId: string
  recipientEmail: string
  sender: SenderIdentity
  objects: MessageObject[]
  attachments: MessageEmailAttachment[]
  storageDriverFactory?: StorageDriverFactory | null
}): Promise<void> {
  const { em, message, recipientUserId, recipientEmail, sender, objects, attachments, storageDriverFactory } = params
  const token = await createMessageAccessToken(em, message.id, recipientUserId)
  const appUrl = resolveAppUrl()
  const viewUrl = appUrl ? `${appUrl}/messages/view/${token}` : null
  if (!appUrl) {
    logDebug('APP_URL missing - email link omitted', { messageId: message.id })
  }
  const copy = await buildEmailCopy(message.sentAt ?? new Date())
  const bodyHtml = await buildEmailBodyHtml(message)
  const attachmentScope = message.tenantId && message.organizationId
    ? { tenantId: message.tenantId, organizationId: message.organizationId }
    : undefined
  const emailAttachments = await mapAttachmentsForEmail(message.id, attachments, {
    em,
    storageDriverFactory,
    scope: attachmentScope,
  })
  logDebug('Sending recipient email', {
    messageId: message.id,
    recipientUserId,
    recipientEmail,
    hasViewUrl: Boolean(viewUrl),
    attachmentsCount: emailAttachments.length,
    from: resolveDefaultEmailFromAddress() ?? null,
  })

  await sendEmail({
    to: recipientEmail,
    subject: message.subject,
    react: MessageEmail({
      subject: message.subject,
      body: message.body,
      bodyHtml,
      senderName: buildSenderLabel(sender),
      sentAtLabel: copy.sentAtLabel,
      viewUrl,
      copy,
      attachmentNames: attachments.map((item) => item.fileName),
      objectLabels: resolveObjectLabels(objects),
    }),
    attachments: emailAttachments,
    tenantId: message.tenantId,
    organizationId: message.organizationId ?? null,
    delivery: 'sync',
  })
}

export async function sendMessageEmailToExternal(params: {
  em?: EntityManager
  message: Message
  email: string | string[]
  sendSeparately?: boolean
  sender: SenderIdentity
  objects: MessageObject[]
  attachments: MessageEmailAttachment[]
  storageDriverFactory?: StorageDriverFactory | null
}): Promise<EmailSendResult> {
  const { em, message, email, sendSeparately, sender, objects, attachments, storageDriverFactory } = params
  const copy = await buildEmailCopy(message.sentAt ?? new Date())
  const bodyHtml = await buildEmailBodyHtml(message)
  const attachmentScope = message.tenantId && message.organizationId
    ? { tenantId: message.tenantId, organizationId: message.organizationId }
    : undefined
  const emailAttachments = await mapAttachmentsForEmail(message.id, attachments, {
    em,
    storageDriverFactory,
    scope: attachmentScope,
  })
  logDebug('Sending external email', {
    messageId: message.id,
    email,
    attachmentsCount: emailAttachments.length,
    from: resolveDefaultEmailFromAddress() ?? null,
  })

  const result = await sendEmailWithResult({
    to: email,
    sendSeparately,
    subject: message.subject,
    react: MessageEmail({
      subject: message.subject,
      body: message.body,
      bodyHtml,
      senderName: buildSenderLabel(sender),
      sentAtLabel: copy.sentAtLabel,
      viewUrl: null,
      copy,
      attachmentNames: attachments.map((item) => item.fileName),
      objectLabels: resolveObjectLabels(objects),
    }),
    attachments: emailAttachments,
    tenantId: message.tenantId,
    organizationId: message.organizationId ?? null,
  })
  logDebug('External email sent', {
    messageId: message.id,
    email,
  })
  return result
}
