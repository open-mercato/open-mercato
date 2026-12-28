import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommunicationChannel } from '../data/entities'

/**
 * Ingest fence for the inbound-sources setting
 * (.ai/specs/2026-11-29-channel-inbound-sources.md, D7).
 *
 * Every write transaction of an ingest started under a known setting version
 * calls `assertInboundSourcesVersion` first: it takes a shared transaction
 * advisory lock on the channel, reads `inbound_sources_updated_at` with
 * `FOR SHARE` and compares it with the version the run started from. That
 * covers the hub's own flushes and, through the `composeTransactionGuard`
 * runtime-context hook, the `messages.messages.compose` transaction that
 * writes the message itself. The setting change takes the same advisory lock
 * exclusively (`inboundSourcesWriterLock`) and then `FOR UPDATE` on the row.
 *
 * The check and the write therefore share one transaction: a write either
 * commits before the save (the save waits for it) or sees the new version and
 * writes nothing. Losing a connection rolls back the write on that connection
 * together with its lock, so no session can be lost while its write is still
 * able to commit. Advisory locks queue in arrival order, so a waiting save is
 * not starved by later writes. No extra connection is held: each check runs on
 * the connection of the write it guards.
 */

const CHANGED_CODE = 'inbound_sources_changed'
const FROZEN_CODE = 'inbound_sources_frozen'
const WRITES_FREEZE_KEY = 'communication_channels:inbound_sources:writes'

export type InboundSourcesStaleReason = 'changed' | 'missing'

export class InboundSourcesChangedError extends Error {
  readonly code = CHANGED_CODE
  constructor(readonly reason: InboundSourcesStaleReason) {
    super('[internal] the channel inbound sources changed since this ingest started')
    this.name = 'InboundSourcesChangedError'
  }
}

export function isInboundSourcesChangedError(error: unknown): error is InboundSourcesChangedError {
  if (error instanceof InboundSourcesChangedError) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; reason?: unknown }
  return candidate.code === CHANGED_CODE && (candidate.reason === 'changed' || candidate.reason === 'missing')
}

export class InboundSourcesWritesFrozenError extends Error {
  readonly code = FROZEN_CODE
  constructor() {
    super('[internal] inbound sources changes are frozen for a rollback')
    this.name = 'InboundSourcesWritesFrozenError'
  }
}

function advisoryKey(channelId: string): string {
  return `communication_channels:inbound_sources:${channelId}`
}

function versionOf(value: Date | string | null | undefined): number | null {
  return value === null || value === undefined ? null : new Date(value).getTime()
}

/**
 * Runs inside the caller's write transaction, before it writes. Throws
 * `InboundSourcesChangedError` when the channel is gone or inactive (deleted,
 * disconnected, paused for a rollback) or its setting version differs from
 * `expectedVersion`; the caller's transaction then rolls back.
 */
export async function assertInboundSourcesVersion(
  transaction: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId'>,
  expectedVersion: number | null,
): Promise<void> {
  await transaction.execute('select pg_advisory_xact_lock_shared(hashtextextended(?, 0))', [advisoryKey(channel.id)])
  const rows = await transaction.execute<Array<{ inbound_sources_updated_at: Date | string | null; is_active: boolean }>>(
    'select inbound_sources_updated_at, is_active from communication_channels where id = ? and tenant_id = ? and deleted_at is null for share',
    [channel.id, channel.tenantId],
  )
  const row = rows[0]
  if (!row || row.is_active !== true) throw new InboundSourcesChangedError('missing')
  if (versionOf(row.inbound_sources_updated_at) !== expectedVersion) throw new InboundSourcesChangedError('changed')
}

/**
 * Taken by the setting change inside its transaction, before its `FOR UPDATE`
 * on the channel row: waits for write transactions already past their check
 * and makes later ones queue behind the change.
 */
export async function inboundSourcesWriterLock(transaction: EntityManager, channelId: string): Promise<void> {
  await transaction.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [advisoryKey(channelId)])
}

/**
 * Taken by the setting change before `inboundSourcesWriterLock`. An operator
 * freezes all changes for a rollback by holding the same key exclusively in a
 * session (`select pg_advisory_lock(hashtextextended('communication_channels:inbound_sources:writes', 0))`):
 * taking it waits for changes already in flight, and while it is held every
 * change is refused with `InboundSourcesWritesFrozenError` instead of waiting.
 */
export async function assertInboundSourcesWritesOpen(transaction: EntityManager): Promise<void> {
  const rows = await transaction.execute<Array<{ acquired: boolean }>>(
    'select pg_try_advisory_xact_lock_shared(hashtextextended(?, 0)) as acquired',
    [WRITES_FREEZE_KEY],
  )
  if (rows[0]?.acquired !== true) throw new InboundSourcesWritesFrozenError()
}

export type InboundSourcesFenceResult<T> =
  | { current: true; value: T }
  | { current: false; reason: InboundSourcesStaleReason }

/**
 * Unlocked read of the setting state a run started from: `null` while it is
 * still current, otherwise why it is not. Used to skip work early; the locked
 * check in each write stays authoritative.
 */
export async function readInboundSourcesStaleReason(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId'>,
  startingVersion: number | null,
): Promise<InboundSourcesStaleReason | null> {
  const rows = await em.fork({ clear: true }).execute<Array<{ inbound_sources_updated_at: Date | string | null; is_active: boolean }>>(
    'select inbound_sources_updated_at, is_active from communication_channels where id = ? and tenant_id = ? and deleted_at is null',
    [channel.id, channel.tenantId],
  )
  const row = rows[0]
  if (!row || row.is_active !== true) return 'missing'
  return versionOf(row.inbound_sources_updated_at) === startingVersion ? null : 'changed'
}

/**
 * Worker-side wrapper around a page of ingests started from `startingVersion`.
 * A cheap unlocked read skips the page when the setting already moved; the
 * authoritative check is the one each ingest write runs (see above). An
 * `InboundSourcesChangedError` thrown by an ingest ends the page and becomes a
 * `{ current: false }` result, so the worker writes no cursor or error for it.
 */
export async function withInboundSourcesFence<T>(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId'>,
  startingVersion: number | null,
  work: () => Promise<T>,
): Promise<InboundSourcesFenceResult<T>> {
  const staleReason = await readInboundSourcesStaleReason(em, channel, startingVersion)
  if (staleReason) return { current: false, reason: staleReason }
  try {
    return { current: true, value: await work() }
  } catch (error) {
    if (isInboundSourcesChangedError(error)) return { current: false, reason: error.reason }
    throw error
  }
}
