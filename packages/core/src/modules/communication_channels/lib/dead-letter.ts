import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChannelIngestDeadLetter } from '../data/entities'
import type { FailedInboundMessage, NormalizedInboundMessage } from './adapter'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isInboundSourcesChangedError } from './inbound-sources-fence'

const logger = createLogger('communication_channels').child({ component: 'dead-letter' })

const DEAD_LETTER_RAW_BODY_MAX_BYTES_DEFAULT = 32_768
const DEAD_LETTER_TRUNCATED_SUFFIX = '…[truncated]'
const DEAD_LETTER_ERROR_MESSAGE_MAX_CHARS = 500

function extractUidFromMetadata(metadata: Record<string, unknown> | undefined): string | null {
  if (!metadata) return null
  if (typeof metadata.uid === 'string') return metadata.uid
  if (typeof metadata.uid === 'number') return String(metadata.uid)
  return null
}

export function extractExternalUid(message: NormalizedInboundMessage): string | null {
  return extractUidFromMetadata(message.channelMetadata as Record<string, unknown> | undefined)
}

function resolveRawBodyCapBytes(): number {
  const envCap = Number.parseInt(process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES ?? '', 10)
  return Number.isFinite(envCap) && envCap > 0 ? envCap : DEAD_LETTER_RAW_BODY_MAX_BYTES_DEFAULT
}

function stripNulBytes(value: string): string {
  return value.includes('\u0000') ? value.replace(/\u0000/g, '') : value
}

/**
 * First N *bytes* of raw text or bytes, for dead-letter forensics. Counts bytes
 * (not UTF-16 code units) so a multi-byte body cannot blow past the intended cap.
 * Strips NUL bytes so PostgreSQL `TEXT` inserts never fail with SQLSTATE 22021,
 * and is idempotent on already-truncated strings so pre-truncated adapter
 * previews do not get a duplicate suffix.
 */
export function truncateRawText(input: string | Uint8Array | null | undefined): string | null {
  if (!input) return null
  const cap = resolveRawBodyCapBytes()
  if (typeof input !== 'string') {
    if (input.byteLength === 0) return null
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength)
    if (buf.byteLength <= cap) {
      const sanitized = stripNulBytes(buf.toString('utf-8'))
      return sanitized.length > 0 ? sanitized : null
    }
    return `${stripNulBytes(buf.subarray(0, cap).toString('utf-8'))}${DEAD_LETTER_TRUNCATED_SUFFIX}`
  }
  if (input.length === 0) return null
  const sanitized = stripNulBytes(input)
  if (sanitized.length === 0) return null
  const alreadyTruncated = sanitized.endsWith(DEAD_LETTER_TRUNCATED_SUFFIX)
  const content = alreadyTruncated ? sanitized.slice(0, -DEAD_LETTER_TRUNCATED_SUFFIX.length) : sanitized
  const buf = Buffer.from(content, 'utf-8')
  if (buf.byteLength <= cap) {
    return alreadyTruncated ? `${content}${DEAD_LETTER_TRUNCATED_SUFFIX}` : content
  }
  return `${buf.subarray(0, cap).toString('utf-8')}${DEAD_LETTER_TRUNCATED_SUFFIX}`
}

/**
 * First N *bytes* of the raw body, for dead-letter forensics. Counts bytes (not
 * UTF-16 code units) so a multi-byte body cannot blow past the intended cap.
 */
export function truncateRawBody(message: NormalizedInboundMessage): string | null {
  return truncateRawText(message.body)
}

export interface BuildFailedInboundMessageArgs {
  externalMessageId: string
  externalUid?: string
  error: unknown
  reason?: string
  rawBody?: string | Uint8Array | null
  channelMetadata?: Record<string, unknown>
}

export function buildFailedInboundMessage(args: BuildFailedInboundMessageArgs): FailedInboundMessage {
  const errorClass = args.error instanceof Error && args.error.name ? args.error.name : 'Error'
  const rawMessage = args.error instanceof Error ? args.error.message : String(args.error ?? 'Unknown error')
  const errorMessage = stripNulBytes(rawMessage).slice(0, DEAD_LETTER_ERROR_MESSAGE_MAX_CHARS) || 'Inbound parse failed'
  return {
    externalMessageId: args.externalMessageId,
    ...(args.externalUid !== undefined ? { externalUid: args.externalUid } : {}),
    errorClass,
    errorMessage,
    ...(args.reason !== undefined ? { reason: args.reason } : {}),
    rawBody: truncateRawText(args.rawBody),
    ...(args.channelMetadata !== undefined ? { channelMetadata: args.channelMetadata } : {}),
  }
}

export interface WriteIngestDeadLetterArgs {
  em: EntityManager
  scope: { tenantId: string; organizationId?: string | null }
  channel: { id: string; providerKey: string }
  message: NormalizedInboundMessage
  err: unknown
  errorMessage: string
  /**
   * Runs first inside the dead-letter's own transaction (the inbound sources
   * version check, spec D7). A failure of the check or of opening the
   * transaction is rethrown: `InboundSourcesChangedError` means the run is stale
   * and stores no message content; anything else is the caller's transient
   * failure.
   */
  guard?: (transaction: EntityManager) => Promise<void>
}

export interface WriteFailedInboundDeadLetterArgs {
  em: EntityManager
  scope: { tenantId: string; organizationId?: string | null }
  channel: { id: string; providerKey: string }
  failed: FailedInboundMessage
  guard?: (transaction: EntityManager) => Promise<void>
}

interface DeadLetterRecordInput {
  scope: { tenantId: string; organizationId?: string | null }
  channel: { id: string; providerKey: string }
  externalUid: string | null
  externalMessageId: string | null
  errorClass: string
  errorMessage: string
  rawBody: string | null
}

function reportDeadLetterWriteFailure(err: unknown, channelId: string): void {
  try {
    getTelemetryRuntime()?.reportError(err, {
      module: 'communication_channels',
      code: 'communication_channels.dead_letter_write_failed',
      attributes: { channelId },
    })
  } catch {
    logger.warn('dead-letter write failure could not be reported', { channelId })
  }
}

async function persistDeadLetterWithGuard(
  em: EntityManager,
  record: DeadLetterRecordInput,
  guard?: (transaction: EntityManager) => Promise<void>,
): Promise<void> {
  const { channel } = record
  if (!guard) {
    try {
      await insertDeadLetter(em, record)
    } catch (ddlErr) {
      logger.error('failed to record dead-letter for channel', { channelId: channel.id, err: ddlErr })
      reportDeadLetterWriteFailure(ddlErr, channel.id)
    }
    return
  }
  // Failures before the insert (the check, opening the transaction) belong to
  // the caller: a stale check stops the page, anything else is handled like a
  // transient ingest failure so the cursor does not move past the message.
  let inserting = false
  try {
    await em.fork({ clear: true }).transactional(async (transaction) => {
      await guard(transaction as EntityManager)
      inserting = true
      await insertDeadLetter(transaction as EntityManager, record)
    })
  } catch (ddlErr) {
    if (!inserting || isInboundSourcesChangedError(ddlErr)) throw ddlErr
    logger.error('failed to record dead-letter for channel', { channelId: channel.id, err: ddlErr })
    reportDeadLetterWriteFailure(ddlErr, channel.id)
  }
}

/**
 * Persist a `ChannelIngestDeadLetter` row for a permanently-failed inbound
 * message so an operator can replay it later. Best-effort: a failure to write
 * the dead-letter row is logged but never thrown, so a bad message cannot block
 * the caller from advancing its cursor (with a `guard`, only the insert itself
 * is best-effort).
 *
 * Idempotent on `(channelId, externalMessageId)`: a replayed page that fails the
 * same message again is a no-op, so the dead-letter table never accumulates
 * duplicate rows for the same poison message.
 */
export async function writeIngestDeadLetter(args: WriteIngestDeadLetterArgs): Promise<void> {
  await persistDeadLetterWithGuard(
    args.em,
    {
      scope: args.scope,
      channel: args.channel,
      externalUid: extractExternalUid(args.message),
      externalMessageId: args.message.externalMessageId ?? null,
      errorClass: args.err instanceof Error ? args.err.name : 'Error',
      errorMessage: args.errorMessage,
      rawBody: truncateRawBody(args.message),
    },
    args.guard,
  )
}

/**
 * Persist a `ChannelIngestDeadLetter` row for an inbound message that failed
 * permanently during adapter-level MIME parsing before normalization completed.
 * Shares the same inbound-sources fence guard and `(channelId, externalMessageId)`
 * idempotency guarantees as `writeIngestDeadLetter`.
 */
export async function writeFailedInboundDeadLetter(args: WriteFailedInboundDeadLetterArgs): Promise<void> {
  const { failed } = args
  await persistDeadLetterWithGuard(
    args.em,
    {
      scope: args.scope,
      channel: args.channel,
      externalUid: failed.externalUid ?? extractUidFromMetadata(failed.channelMetadata),
      externalMessageId: failed.externalMessageId || null,
      errorClass: failed.errorClass || 'Error',
      errorMessage: failed.errorMessage || 'Inbound parse failed',
      rawBody: truncateRawText(failed.rawBody),
    },
    args.guard,
  )
}

async function insertDeadLetter(em: EntityManager, record: DeadLetterRecordInput): Promise<void> {
  const { scope, channel, externalUid, externalMessageId, errorClass, errorMessage, rawBody } = record
  if (externalMessageId) {
    const existing = await findOneWithDecryption(
      em,
      ChannelIngestDeadLetter,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? null,
        channelId: channel.id,
        externalMessageId,
      },
      undefined,
      { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
    )
    if (existing) return
  }
  const deadLetter = em.create(ChannelIngestDeadLetter, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId ?? null,
    channelId: channel.id,
    providerKey: channel.providerKey,
    externalUid,
    externalMessageId,
    errorClass,
    errorMessage,
    rawBody,
  })
  em.persist(deadLetter)
  await em.flush()
}
