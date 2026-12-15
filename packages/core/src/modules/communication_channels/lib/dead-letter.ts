import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChannelIngestDeadLetter } from '../data/entities'
import type { NormalizedInboundMessage } from './adapter'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isInboundSourcesChangedError } from './inbound-sources-fence'

const logger = createLogger('communication_channels').child({ component: 'dead-letter' })

const DEAD_LETTER_RAW_BODY_MAX_BYTES_DEFAULT = 32_768

export function extractExternalUid(message: NormalizedInboundMessage): string | null {
  const meta = message.channelMetadata as Record<string, unknown> | undefined
  if (meta && typeof meta.uid === 'string') return meta.uid
  if (meta && typeof meta.uid === 'number') return String(meta.uid)
  return null
}

/**
 * First N *bytes* of the raw body, for dead-letter forensics. Counts bytes (not
 * UTF-16 code units) so a multi-byte body cannot blow past the intended cap.
 */
export function truncateRawBody(message: NormalizedInboundMessage): string | null {
  const envCap = Number.parseInt(process.env.OM_CHANNEL_DEAD_LETTER_RAW_BODY_MAX_BYTES ?? '', 10)
  const cap = Number.isFinite(envCap) && envCap > 0 ? envCap : DEAD_LETTER_RAW_BODY_MAX_BYTES_DEFAULT
  const body = message.body ?? ''
  if (body.length === 0) return null
  const buf = Buffer.from(body, 'utf-8')
  if (buf.byteLength <= cap) return body
  return `${buf.subarray(0, cap).toString('utf-8')}…[truncated]`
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
  const { em, channel, guard } = args
  if (!guard) {
    try {
      await insertDeadLetter(em, args)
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
      await insertDeadLetter(transaction as EntityManager, args)
    })
  } catch (ddlErr) {
    if (!inserting || isInboundSourcesChangedError(ddlErr)) throw ddlErr
    logger.error('failed to record dead-letter for channel', { channelId: channel.id, err: ddlErr })
    reportDeadLetterWriteFailure(ddlErr, channel.id)
  }
}

async function insertDeadLetter(em: EntityManager, args: WriteIngestDeadLetterArgs): Promise<void> {
  const { scope, channel, message, err, errorMessage } = args
  const externalMessageId = message.externalMessageId ?? null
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
    externalUid: extractExternalUid(message),
    externalMessageId,
    errorClass: err instanceof Error ? err.name : 'Error',
    errorMessage,
    rawBody: truncateRawBody(message),
  })
  em.persist(deadLetter)
  await em.flush()
}
