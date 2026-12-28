import { dispatchExtraction } from '../../lib/extractionDispatch'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { Webhook } from 'svix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CacheStrategy } from '@open-mercato/cache'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { InboxSettings, InboxEmail } from '../../data/entities'
import type { ResendInboundAttachment } from '../../data/validators'
import { emailContentHash, legacyContentHash, parseAddressListField, parseInboundEmail, type ParsedEmail } from '../../lib/emailParser'
import { resolveErrorTranslate } from '../../lib/errorTranslate'
import { createInboundResendClient } from '../../lib/resendClient'
import {
  reportInboundAttachmentError,
  warnIfStoredInboundAttachmentsReadableByUnguardedReaders,
} from '../../lib/inboundAttachments'
import { ensureInboundAttachmentMaintenanceScheduleLazily } from '../../lib/inboundAttachmentSchedule'
import {
  catchUpStrandedInboundAttachmentIngestsSafely,
  enqueueNewInboundAttachmentIngest,
  findCollidingInboundEmail,
  intakeRecordsAttachments,
  NO_INBOUND_ATTACHMENTS,
  persistInboundEmailWithLedger,
  readResendInboundAttachments,
  reenqueueDuplicateInboundAttachmentIngest,
  resolveInboundAttachmentIntake,
  type InboundAttachmentIntake,
} from '../../lib/inboundAttachmentWebhook'
import { checkRateLimit } from '../../lib/rateLimiter'
import { emitInboxOpsEvent } from '../../events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import {
  readBoundedRequestBody,
  resolveWebhookBodyLimitBytes,
  WebhookBodyTooLargeError,
} from '@open-mercato/shared/lib/webhooks'

const logger = createLogger('inbox_ops').child({ component: 'webhook' })

export const metadata = {
  POST: { requireAuth: false },
}

const MAX_PAYLOAD_SIZE = resolveWebhookBodyLimitBytes(
  process.env.INBOX_OPS_WEBHOOK_MAX_BODY_BYTES ?? process.env.OM_WEBHOOK_MAX_BODY_BYTES,
  2 * 1024 * 1024,
)
const REPLAY_WINDOW_MS = 5 * 60 * 1000 // 5 minutes
const MAX_RECIPIENTS = 1000

function isTimestampFresh(timestamp: string): boolean {
  if (!timestamp) return false
  const timestampMs = parseInt(timestamp, 10) * 1000
  if (isNaN(timestampMs)) return false
  return Math.abs(Date.now() - timestampMs) <= REPLAY_WINDOW_MS
}

const HMAC_HEX_PATTERN = /^[0-9a-fA-F]{64}$/

function extractHmacHex(signature: string): string | null {
  if (!signature) return null
  const received = signature.startsWith('sha256=')
    ? signature.slice('sha256='.length)
    : signature
  return HMAC_HEX_PATTERN.test(received) ? received : null
}

function verifyHmacSignature(
  payload: string,
  signature: string,
  timestamp: string,
  secret: string,
): boolean {
  if (!signature || !timestamp || !secret) return false

  if (!isTimestampFresh(timestamp)) return false

  const received = extractHmacHex(signature)
  if (!received) return false

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`)
    .digest('hex')

  return timingSafeEqual(
    Buffer.from(received, 'hex'),
    Buffer.from(expected, 'hex'),
  )
}

// True when the signature verifies against ANY of the candidate secrets. Used
// to bind the inbound signature to the resolved tenant: once the target inbox
// declares its own per-tenant secret, the global INBOX_OPS_WEBHOOK_SECRET is no
// longer accepted for that inbox, so a holder of the global key alone cannot
// forge mail into a tenant that opted into a dedicated secret.
function verifyHmacAgainstAny(
  payload: string,
  signature: string,
  timestamp: string,
  secrets: string[],
): boolean {
  for (const secret of secrets) {
    if (secret && verifyHmacSignature(payload, signature, timestamp, secret)) return true
  }
  return false
}

function secretFingerprint(secret: string): string {
  return createHmac('sha256', 'inbox_ops:rate_limit:salt').update(secret).digest('hex').slice(0, 32)
}

function verifySvixSignature(
  rawBody: string,
  headers: Record<string, string>,
  secret: string,
): boolean {
  try {
    const wh = new Webhook(secret)
    wh.verify(rawBody, {
      'svix-id': headers['svix-id'],
      'svix-timestamp': headers['svix-timestamp'],
      'svix-signature': headers['svix-signature'],
    })
    return true
  } catch {
    return false
  }
}

async function fetchResendEmail(emailId: string): Promise<{
  from?: string
  to?: string[]
  subject?: string
  text?: string
  html?: string
  messageId?: string
  replyTo?: string
  inReplyTo?: string
  references?: string[]
  attachments: ResendInboundAttachment[]
}> {
  const resend = createInboundResendClient()
  const { data, error } = await resend.emails.receiving.get(emailId)
  if (error || !data) {
    throw new Error(`Failed to fetch Resend email ${emailId}: ${error?.message || 'unknown error'}`)
  }

  const boundField = (field: 'text' | 'html', value: string | null | undefined): string | undefined => {
    if (typeof value !== 'string') return undefined
    if (value.length > MAX_PAYLOAD_SIZE) {
      logger.warn('Truncated oversized Resend inbound email body field', {
        field,
        length: value.length,
        maxLength: MAX_PAYLOAD_SIZE,
      })
      return value.slice(0, MAX_PAYLOAD_SIZE)
    }
    return value
  }

  return {
    from: data.from,
    to: data.to,
    subject: data.subject,
    text: boundField('text', data.text),
    html: boundField('html', data.html),
    messageId: data.message_id,
    replyTo: data.reply_to?.[0] ?? undefined,
    inReplyTo: data.headers?.['in-reply-to'] ?? undefined,
    references: data.headers?.['references']?.split(/\s+/).filter(Boolean),
    attachments: readResendInboundAttachments(data.attachments),
  }
}

type AuthenticatedWebhook =
  | { kind: 'custom'; signature: string; timestamp: string }
  | { kind: 'resend' }

function authenticateWebhookHeaders(req: Request, rawBody: string):
  | { ok: true; data: AuthenticatedWebhook }
  | { ok: false; response: NextResponse }
{
  const customSig = req.headers.get('x-webhook-signature')
  const svixId = req.headers.get('svix-id')

  if (customSig) {
    const timestamp = req.headers.get('x-webhook-timestamp') || ''
    // Cheap, secret-independent gate first: reject replayed/stale requests
    // before rate limiting or parsing. The HMAC itself is verified later,
    // against the secret bound to the resolved inbox, so a holder of the
    // global secret cannot inject into a tenant that owns its own secret.
    if (!isTimestampFresh(timestamp)) {
      return { ok: false, response: NextResponse.json({ error: 'Invalid signature' }, { status: 400 }) }
    }
    return { ok: true, data: { kind: 'custom', signature: customSig, timestamp } }
  }

  if (svixId) {
    const signingSecret = process.env.RESEND_WEBHOOK_SIGNING_SECRET
    if (!signingSecret) {
      logger.error('RESEND_WEBHOOK_SIGNING_SECRET not configured')
      return { ok: false, response: NextResponse.json({ error: 'Service unavailable' }, { status: 503 }) }
    }
    const headers: Record<string, string> = {
      'svix-id': svixId,
      'svix-timestamp': req.headers.get('svix-timestamp') || '',
      'svix-signature': req.headers.get('svix-signature') || '',
    }
    if (!verifySvixSignature(rawBody, headers, signingSecret)) {
      return { ok: false, response: NextResponse.json({ error: 'Invalid signature' }, { status: 400 }) }
    }
    return { ok: true, data: { kind: 'resend' } }
  }

  return { ok: false, response: NextResponse.json({ error: 'Missing signature headers' }, { status: 400 }) }
}

function parseJsonObject(rawBody: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawBody)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export async function POST(req: Request) {
  const hasCustomSecret = Boolean(process.env.INBOX_OPS_WEBHOOK_SECRET)
  const hasResendSecret = Boolean(process.env.RESEND_WEBHOOK_SIGNING_SECRET)
  if (!hasCustomSecret && !hasResendSecret && !req.headers.get('x-webhook-signature')) {
    logger.error('Neither INBOX_OPS_WEBHOOK_SECRET nor RESEND_WEBHOOK_SIGNING_SECRET is configured')
    return NextResponse.json({ error: 'Service unavailable' }, { status: 503 })
  }

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(req, { maxBytes: MAX_PAYLOAD_SIZE })
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
    }
    return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  }

  const verified = authenticateWebhookHeaders(req, rawBody)
  if (!verified.ok) {
    return verified.response
  }

  if (verified.data.kind === 'custom' && !extractHmacHex(verified.data.signature)) {
    const translate = await resolveErrorTranslate()
    return NextResponse.json({ error: translate('inbox_ops.errors.invalidSignature', 'Invalid signature') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const limiter = tryResolve<RateLimiterService>(container, 'rateLimiterService')

  let cache: CacheStrategy | null = null
  try {
    cache = container.resolve('cache') as CacheStrategy
  } catch {
    // Cache not available — the limiter now fails closed with a process-local
    // bucket instead of waving the request through.
  }

  // Enforce the admission rate limit before parsing JSON or recipient headers,
  // so throttled requests are rejected without spending CPU on payload parsing.
  const globalSecret = process.env.INBOX_OPS_WEBHOOK_SECRET || ''
  let admissionBucketKey = 'webhook:resend'
  if (verified.data.kind === 'custom') {
    const clientIp = getClientIp(req, limiter?.trustProxyDepth)
    if (clientIp && isIP(clientIp)) {
      admissionBucketKey = `webhook:admission:custom:ip:${clientIp}`
    } else if (verifyHmacSignature(
      rawBody,
      verified.data.signature,
      verified.data.timestamp,
      globalSecret,
    )) {
      admissionBucketKey = `webhook:admission:custom:global:${secretFingerprint(globalSecret)}`
    } else {
      admissionBucketKey = 'webhook:admission:custom:unverified'
    }
  }
  const anonymous = admissionBucketKey === 'webhook:admission:custom:unverified'
  const admissionRateCheck = anonymous
    ? await checkRateLimit(cache, admissionBucketKey, undefined, { maxPerMinute: 300, maxPerHour: 3000, maxPerDay: 30000 }, limiter)
    : await checkRateLimit(cache, admissionBucketKey, undefined, undefined, limiter)
  if (!admissionRateCheck.allowed) {
    return rateLimitedResponse(admissionRateCheck.retryAfterSeconds)
  }

  let emailInput: Parameters<typeof parseInboundEmail>[0]
  let resendAttachments: ResendInboundAttachment[] | null = null
  let providerEmailId: string | null = null

  if (verified.data.kind === 'custom') {
    const payload = parseJsonObject(rawBody)
    if (!payload) {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }
    emailInput = {
      from: payload.from as string | undefined,
      to: payload.to as string | string[] | undefined,
      subject: payload.subject as string | undefined,
      text: payload.text as string | undefined,
      html: payload.html as string | undefined,
      messageId: payload.messageId as string | undefined,
      replyTo: payload.replyTo as string | undefined,
      inReplyTo: payload.inReplyTo as string | undefined,
      references: payload.references as string | string[] | undefined,
    }
  } else {
    const rawEnvelope = parseJsonObject(rawBody)
    if (!rawEnvelope) {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    }
    const envelope = rawEnvelope as { type?: string; data?: { email_id?: string; from?: string; to?: string[] } }
    if (envelope.type !== 'email.received') {
      return NextResponse.json({ ok: true })
    }
    const emailId = envelope.data?.email_id
    if (!emailId) {
      return NextResponse.json({ error: 'Missing email_id in Resend payload' }, { status: 400 })
    }
    const emailFields = await fetchResendEmail(emailId)
    resendAttachments = emailFields.attachments
    providerEmailId = emailId
    const to = [...(envelope.data?.to ?? []), ...(emailFields.to ?? [])]
    emailInput = {
      from: emailFields.from,
      to,
      subject: emailFields.subject,
      text: emailFields.text,
      html: emailFields.html,
      messageId: emailFields.messageId,
      replyTo: emailFields.replyTo,
      inReplyTo: emailFields.inReplyTo,
      references: emailFields.references,
    }
  }

  const parsedRecipients = parseAddressListField(emailInput.to, { maxItems: MAX_RECIPIENTS + 1 })
  if (parsedRecipients.length === 0) {
    return NextResponse.json({ error: 'Missing recipient address' }, { status: 400 })
  }

  if (parsedRecipients.length > MAX_RECIPIENTS) {
    return NextResponse.json({ error: 'Too many recipients' }, { status: 400 })
  }

  const recipients = [...new Set(parsedRecipients.map(({ email }) => email))]

  if (anonymous) {
    for (const recipient of recipients) {
      const key = `webhook:admission:custom:inbox:${secretFingerprint(recipient.toLowerCase())}`
      const allowed = await checkRateLimit(cache, key, undefined, undefined, limiter)
      if (!allowed.allowed) return rateLimitedResponse(allowed.retryAfterSeconds)
    }
  }

  const rootEm = container.resolve('em') as EntityManager
  const em = rootEm.fork()

  // No explicit scope: decryptEntitiesWithFallbackScope reads tenant/org off the
  // resolved row, which is exactly what binds webhook_secret to its own tenant.
  const active = { isActive: true, deletedAt: null }
  const matches = recipients.length === 1
    ? [await findOneWithDecryption(em, InboxSettings, { ...active, inboxAddress: recipients[0] })]
    : await findWithDecryption(em, InboxSettings, { ...active, inboxAddress: { $in: recipients } }, { limit: 2 })
  const settings = matches[0]

  // Final HMAC verification for the custom provider path: bind the signature to
  // the resolved tenant. When the inbox declares its own secret, ONLY that
  // secret is accepted; otherwise the global secret is accepted (back-compat).
  // For an unknown `to` we still require the global secret so the endpoint never
  // behaves as an unauthenticated probe oracle.
  if (verified.data.kind === 'custom') {
    const inboxSecret = settings?.webhookSecret || ''
    if (!inboxSecret && !globalSecret) {
      const translate = await resolveErrorTranslate()
      return NextResponse.json({ error: translate('inbox_ops.errors.serviceUnavailable', 'Service unavailable') }, { status: 503 })
    }
    const acceptableSecrets = inboxSecret ? [inboxSecret] : [globalSecret]
    const signatureValid = verifyHmacAgainstAny(
      rawBody,
      verified.data.signature,
      verified.data.timestamp,
      acceptableSecrets,
    )
    if (!signatureValid) {
      const translate = await resolveErrorTranslate()
      return NextResponse.json({ error: translate('inbox_ops.errors.invalidSignature', 'Invalid signature') }, { status: 400 })
    }

    const verifiedBucketKey = settings
      ? `webhook:verified:custom:inbox:${settings.id}`
      : `webhook:verified:custom:${secretFingerprint(globalSecret)}`
    const verifiedRateCheck = await checkRateLimit(cache, verifiedBucketKey, settings?.tenantId, undefined, limiter)
    if (!verifiedRateCheck.allowed) {
      return rateLimitedResponse(verifiedRateCheck.retryAfterSeconds)
    }
  }

  if (matches.length > 1) {
    return NextResponse.json({ error: 'Multiple destination inboxes' }, { status: 400 })
  }
  if (!settings) {
    return NextResponse.json({ ok: true })
  }

  // Per-tenant bucket keyed on the RESOLVED tenant (not the raw `to`), so it
  // cannot be diluted by alias addresses that map to the same inbox.
  const tenantRateCheck = await checkRateLimit(
    cache,
    `webhook:tenant:${settings.tenantId}`,
    settings.tenantId,
    undefined, limiter,
  )
  if (!tenantRateCheck.allowed) {
    return rateLimitedResponse(tenantRateCheck.retryAfterSeconds)
  }

  const toAddress = settings.inboxAddress

  let attachmentIntake: InboundAttachmentIntake = NO_INBOUND_ATTACHMENTS
  if (resendAttachments !== null) {
    let attachmentServiceError: unknown = null
    attachmentIntake = resolveInboundAttachmentIntake({
      parts: resendAttachments,
      attachmentServiceAvailable: () => {
        try {
          return tryResolve(container, 'attachmentService') !== undefined
        } catch (resolveError) {
          attachmentServiceError = resolveError
          return false
        }
      },
    })
    if (attachmentServiceError) {
      reportInboundAttachmentError(attachmentServiceError, 'inbox_ops.attachment_service_unavailable', { tenantId: settings.tenantId })
      return attachmentServiceUnavailableResponse()
    }
  }
  const parsed = parseInboundEmail(emailInput, { attachmentIds: attachmentIntake.attachmentIds })

  const inbound: InboundEmailContext = {
    container,
    rootEm,
    em,
    settings,
    scope: { tenantId: settings.tenantId, organizationId: settings.organizationId },
    toAddress,
    parsed,
    attachmentIntake,
    providerEmailId,
  }
  const response = await receiveInboundEmail(inbound)
  await catchUpStrandedInboundAttachmentIngestsSafely({ em: rootEm.fork(), scope: inbound.scope })
  return response
}

type InboundEmailContext = {
  container: AwilixContainer
  rootEm: EntityManager
  em: EntityManager
  settings: InboxSettings
  scope: { tenantId: string; organizationId: string }
  toAddress: string
  parsed: ParsedEmail
  attachmentIntake: InboundAttachmentIntake
  providerEmailId: string | null
}

async function receiveInboundEmail(inbound: InboundEmailContext): Promise<NextResponse> {
  const { em, settings, parsed, attachmentIntake } = inbound
  const duplicate = await checkDuplicate(em, settings, parsed, attachmentIntake.attachmentIds)
  if (duplicate) {
    return answerDuplicate(inbound, em, duplicate)
  }

  const maxTextSize = parseInt(process.env.INBOX_OPS_MAX_TEXT_SIZE || '204800', 10)
  const cleanedText = parsed.cleanedText.slice(0, maxTextSize)

  const values = {
    messageId: parsed.messageId,
    contentHash: parsed.contentHash,
    forwardedByAddress: parsed.from.email,
    forwardedByName: parsed.from.name || null,
    toAddress: inbound.toAddress,
    subject: parsed.subject,
    replyTo: parsed.replyTo,
    inReplyTo: parsed.inReplyTo,
    emailReferences: parsed.references,
    rawText: parsed.rawText,
    rawHtml: parsed.rawHtml,
    cleanedText,
    threadMessages: parsed.threadMessages,
    detectedLanguage: parsed.detectedLanguage,
    receivedAt: new Date(),
    status: 'received' as const,
    isActive: true,
    organizationId: settings.organizationId,
    tenantId: settings.tenantId,
  }

  let email: InboxEmail
  try {
    if (inbound.providerEmailId && intakeRecordsAttachments(attachmentIntake)) {
      email = await persistInboundEmailWithLedger({
        em,
        values,
        intake: attachmentIntake,
        providerEmailId: inbound.providerEmailId,
      })
    } else {
      email = em.create(InboxEmail, values)
      em.persist(email)
      await em.flush()
    }
  } catch (error) {
    // Another delivery may have won the unique index race. Confirm the
    // scoped winner on a clean manager before acknowledging the loser.
    const isCollision = isUniqueViolation(error)
      || error instanceof UniqueConstraintViolationException
      || (error instanceof Error && 'code' in error && error.code === '23505')
    if (!isCollision) throw error
    const collisionEm = inbound.rootEm.fork()
    const collided = await findCollidingInboundEmail(collisionEm, inbound.scope, parsed)
    if (!collided) throw error
    return answerDuplicate(inbound, collisionEm, collided)
  }

  if (attachmentIntake.kind === 'ingest') {
    const enqueued = await enqueueNewInboundAttachmentIngest(email)
    await ensureInboundAttachmentMaintenanceScheduleLazily(inbound.container)
    return enqueued.ok ? NextResponse.json({ ok: true }) : attachmentIngestEnqueueFailedResponse()
  }

  await dispatchExtraction(email)

  if (attachmentIntake.kind === 'blocked') {
    await warnAboutStoredAttachmentsSafely(inbound.rootEm.fork(), attachmentIntake.readers)
  }

  return NextResponse.json({ ok: true })
}

async function answerDuplicate(
  inbound: InboundEmailContext,
  em: EntityManager,
  duplicate: InboxEmail | null,
): Promise<NextResponse> {
  if (duplicate) {
    const requeued = await reenqueueDuplicateInboundAttachmentIngest({ em, email: duplicate })
    if (requeued === 'enqueue_failed') {
      return attachmentIngestEnqueueFailedResponse()
    }
  }
  try {
    await emitInboxOpsEvent('inbox_ops.email.deduplicated', {
      tenantId: inbound.scope.tenantId,
      organizationId: inbound.scope.organizationId,
      toAddress: inbound.toAddress,
    }, organizationEventScope(inbound.scope))
  } catch (eventError) {
    logger.error('Failed to emit deduplicated event', { err: eventError })
  }
  return NextResponse.json({ ok: true })
}

function attachmentIngestEnqueueFailedResponse(): NextResponse {
  return NextResponse.json({ error: 'Failed to queue attachment ingestion' }, { status: 500 })
}

function attachmentServiceUnavailableResponse(): NextResponse {
  return NextResponse.json({ error: 'Attachment storage unavailable' }, { status: 500 })
}

async function warnAboutStoredAttachmentsSafely(em: EntityManager, readers: string[]): Promise<void> {
  try {
    await warnIfStoredInboundAttachmentsReadableByUnguardedReaders(em, readers)
  } catch (error) {
    logger.warn('Failed to check stored inbound attachments against unguarded readers', { err: error })
  }
}

function rateLimitedResponse(retryAfterSeconds?: number): NextResponse {
  return NextResponse.json(
    { error: 'Rate limit exceeded' },
    {
      status: 429,
      headers: retryAfterSeconds ? { 'Retry-After': String(retryAfterSeconds) } : undefined,
    },
  )
}

async function checkDuplicate(
  em: EntityManager,
  settings: InboxSettings,
  parsed: ParsedEmail,
  attachmentIds: readonly string[] = [],
): Promise<InboxEmail | null> {
  const scope = { tenantId: settings.tenantId, organizationId: settings.organizationId }
  // Soft deletion intentionally suppresses replay, matching both unique indexes.
  if (parsed.messageId) {
    const byMessageId = await findOneWithDecryption(
      em, InboxEmail, { ...scope, messageId: parsed.messageId }, undefined, scope,
    )
    if (byMessageId) return byMessageId
  }

  const byHash = await findOneWithDecryption(
    em, InboxEmail, { ...scope, contentHash: parsed.contentHash }, undefined, scope,
  )
  if (byHash) return byHash

  if (attachmentIds.length > 0) return null

  const legacy = await findOneWithDecryption(
    em, InboxEmail, { ...scope, contentHash: legacyContentHash(parsed) }, undefined, scope,
  )
  // Retention may have removed the body. A prefix alone cannot prove a replay.
  if (legacy && (legacy.rawText || legacy.rawHtml) &&
    emailContentHash(legacy.subject, legacy.forwardedByAddress, legacy.rawText ?? null, legacy.rawHtml ?? null) === parsed.contentHash) {
    return legacy
  }
  return null
}

export const openApi: OpenApiRouteDoc = {
  tag: 'InboxOps',
  summary: 'Inbound email webhook',
  methods: {
    POST: {
      summary: 'Receive forwarded email from provider webhook',
      description: 'Public endpoint — validated by provider HMAC signature or Resend/Svix signature. Rate limited per tenant. For Resend emails with attachments, 200 means the email was stored and queued for attachment ingestion; inbox_ops.email.received is emitted once the attachments are processed (at once when the webhook already skipped every part, for example by the size limits).',
      requestBody: {
        contentType: 'application/json',
        schema: z.object({
          from: z.string().optional(),
          to: z.union([z.string(), z.array(z.string())]).optional(),
          subject: z.string().optional(),
          text: z.string().optional(),
          html: z.string().optional(),
          messageId: z.string().optional(),
          replyTo: z.string().optional(),
          inReplyTo: z.string().optional(),
          references: z.union([z.string(), z.array(z.string())]).optional(),
        }),
      },
      responses: [
        { status: 200, description: 'Email received and queued for processing' },
        { status: 400, description: 'Invalid payload or signature' },
        { status: 413, description: 'Payload too large' },
        { status: 429, description: 'Rate limit exceeded' },
        { status: 500, description: 'The attachment ingestion could not be queued, or the attachment storage service could not be constructed for an email with attachments while ingestion is on; nothing is stored and the provider redelivers the webhook' },
        { status: 503, description: 'Webhook secret not configured' },
      ],
    },
  },
}
