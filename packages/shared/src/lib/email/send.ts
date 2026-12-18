import React from 'react'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseBooleanWithDefault } from '../boolean'
import {
  isEmailDeliveryDisabled,
  resolveDefaultEmailFromAddress,
} from './config'
import { getRegisteredEmailTransport } from './transport'

export type EmailAttachment = {
  filename: string
  content: string
  contentType?: string
}

export type EmailDeliveryMode = 'sync' | 'queued'

/**
 * What became of one `sendEmailWithResult()` call, so a caller can link later provider delivery events
 * (delivered, bounced, complained) back to what it sent.
 *
 * - `sent`: the provider accepted the message now. `externalMessageId` is the provider's id when the
 *   transport reports one; delivery-status events carry the same id.
 * - `queued`: the message was persisted for queued delivery. `deliveryId` identifies the queued row; the
 *   provider id arrives later with the `communication_channels.system_email.sent` event.
 * - `skipped`: email delivery is disabled for this instance (`OM_DISABLE_EMAIL_DELIVERY`, test mode).
 *   Nothing left the instance; callers recording a delivery should not record it as sent.
 *
 * Every field but `status` is optional: a transport that predates this result reports nothing else.
 */
export type SendEmailResult = {
  status: 'sent' | 'queued' | 'skipped'
  providerKey?: string
  externalMessageId?: string
  deliveryId?: string
}

export type SendEmailOptions = {
  to: string
  subject: string
  react?: React.ReactElement
  html?: string
  text?: string
  from?: string
  replyTo?: string
  attachments?: EmailAttachment[]
  /**
   * Extra MIME headers for this message.
   *
   * Added for RFC 8058 one-click unsubscribe: `List-Unsubscribe` and `List-Unsubscribe-Post` cannot be
   * expressed in the body, and Gmail's and Yahoo's bulk-sender rules require them — so a marketing module
   * without a way to set a header cannot reach the two largest mailboxes whatever else it does right.
   *
   * Optional, and a transport may not be able to honour them: a provider API that takes only `to`, `subject`
   * and a body has nowhere to put one. A transport that cannot set them sends the message without them
   * rather than failing, because a message with no `List-Unsubscribe` still carries the footer link.
   */
  headers?: Record<string, string>
  tenantId?: string
  organizationId?: string | null
  /** Overrides the instance-wide `OM_SYSTEM_EMAIL_DELIVERY` mode for this send. */
  delivery?: EmailDeliveryMode
}

export type ResolvedEmailPayload = {
  to: string
  subject: string
  react?: React.ReactElement
  html?: string
  text?: string
  from: string
  /**
   * True when `from` was filled in from the instance-wide environment defaults rather than chosen by
   * the caller. Transports use this to decide whether a tenant's own configured sender may take
   * precedence: `from` is never empty by the time it reaches a transport, so without this flag a
   * per-tenant sender is unreachable. Absent means "caller chose it" for older transports.
   */
  fromIsInstanceDefault?: boolean
  replyTo?: string
  attachments?: EmailAttachment[]
  /** See `SendEmailOptions.headers`. Passed through untouched; a transport honours what it can. */
  headers?: Record<string, string>
  tenantId?: string
  organizationId?: string | null
  delivery?: EmailDeliveryMode
}

type CapturedEmail = {
  to: string
  subject: string
  from: string | null
  replyTo: string | null
  links: string[]
  text: string
  capturedAt: string
}

type ReactElementProps = {
  href?: unknown
  children?: unknown
}

const DEFAULT_TEST_EMAIL_CAPTURE_PATH = join(tmpdir(), 'open-mercato-email-capture.jsonl')

function resolveTestEmailCapturePath(): string {
  return process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || DEFAULT_TEST_EMAIL_CAPTURE_PATH
}

function readElementProps(node: React.ReactElement): ReactElementProps {
  return node.props as ReactElementProps
}

function collectEmailLinks(node: unknown, links: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return links
  if (Array.isArray(node)) {
    for (const child of node) collectEmailLinks(child, links)
    return links
  }
  if (React.isValidElement(node)) {
    const props = readElementProps(node)
    if (typeof props.href === 'string' && props.href.length > 0) links.push(props.href)
    collectEmailLinks(props.children, links)
  }
  return links
}

function collectEmailText(node: unknown, parts: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return parts
  if (typeof node === 'string' || typeof node === 'number') {
    parts.push(String(node))
    return parts
  }
  if (Array.isArray(node)) {
    for (const child of node) collectEmailText(child, parts)
    return parts
  }
  if (React.isValidElement(node)) {
    collectEmailText(readElementProps(node).children, parts)
  }
  return parts
}

async function captureEmailForTests(options: SendEmailOptions): Promise<void> {
  if (!parseBooleanWithDefault(process.env.OM_TEST_MODE, false)) return

  const capturePath = resolveTestEmailCapturePath()
  const record: CapturedEmail = {
    to: options.to,
    subject: options.subject,
    from: options.from ?? resolveDefaultEmailFromAddress() ?? null,
    replyTo: options.replyTo ?? null,
    links: collectEmailLinks(options.react),
    text: collectEmailText(options.react).join(' ').replace(/\s+/g, ' ').trim(),
    capturedAt: new Date().toISOString(),
  }

  await mkdir(dirname(capturePath), { recursive: true })
  await appendFile(capturePath, `${JSON.stringify(record)}\n`, 'utf8')
}

/**
 * Send a system email. Unchanged contract: resolves when the transport has sent or queued the message.
 * Use `sendEmailWithResult` when the caller needs the provider message id or the queued delivery id.
 */
export async function sendEmail(options: SendEmailOptions): Promise<void> {
  await sendEmailWithResult(options)
}

/**
 * Same as `sendEmail`, and reports what became of the message (see `SendEmailResult`) so the caller can
 * link later `communication_channels.message.delivery_status` events to it.
 */
export async function sendEmailWithResult(options: SendEmailOptions): Promise<SendEmailResult> {
  await captureEmailForTests(options)
  if (isEmailDeliveryDisabled()) return { status: 'skipped' }

  const fromAddr = options.from || resolveDefaultEmailFromAddress()
  if (!fromAddr) {
    throw new Error('EMAIL_FROM_NOT_CONFIGURED: set NOTIFICATIONS_EMAIL_FROM, EMAIL_FROM, or ADMIN_EMAIL')
  }

  const transport = getRegisteredEmailTransport()
  if (!transport) {
    throw new Error('EMAIL_TRANSPORT_NOT_CONFIGURED: enable an outbound email provider module')
  }

  const result = await transport.send({
    to: options.to,
    subject: options.subject,
    react: options.react,
    html: options.html,
    text: options.text,
    from: fromAddr,
    fromIsInstanceDefault: !options.from,
    replyTo: options.replyTo,
    attachments: options.attachments,
    headers: options.headers,
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    delivery: options.delivery,
  })
  return result ? { ...result, status: result.status ?? 'sent' } : { status: 'sent' }
}
