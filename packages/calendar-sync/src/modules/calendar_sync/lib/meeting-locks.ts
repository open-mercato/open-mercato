import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CalendarConnection } from '../data/entities'
import { readChannelForShare, readChannelForUpdate } from './channel-reader'

export class CalendarFenceLostError extends Error {
  readonly code = 'calendar_sync_fence_lost'
  readonly reason: 'lease_lost' | 'connection_inactive' | 'generation_mismatch' | 'isolation_level'

  constructor(
    reason: 'lease_lost' | 'connection_inactive' | 'generation_mismatch' | 'isolation_level',
    message?: string,
  ) {
    super(message ?? `[internal] calendar_sync fence lost (${reason})`)
    this.name = 'CalendarFenceLostError'
    this.reason = reason
  }
}

export class CalendarHubConflictError extends Error {
  readonly code = 'calendar_sync_hub_conflict'

  constructor(message = 'Interaction updated concurrently during calendar sync write') {
    super(message)
    this.name = 'CalendarHubConflictError'
  }
}

function sortKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

async function acquireAdvisoryXactLock(trx: EntityManager, key: string): Promise<void> {
  const conn = typeof trx.getConnection === 'function' ? trx.getConnection() : null
  if (!conn || typeof conn.execute !== 'function') return
  await conn.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [key], 'all', trx.getTransactionContext?.())
}

export async function acquireMeetingLock(
  trx: EntityManager,
  organizationId: string,
  icalUid: string,
): Promise<void> {
  await acquireAdvisoryXactLock(trx, `calendar_sync:meeting:${organizationId}:${icalUid}`)
}

export async function acquireMeetingLocksOrdered(
  trx: EntityManager,
  organizationId: string,
  icalUids: readonly string[],
): Promise<void> {
  const unique = [...new Set(icalUids.filter(Boolean))]
  unique.sort((a, b) =>
    sortKeyHash(`calendar_sync:meeting:${organizationId}:${a}`).localeCompare(
      sortKeyHash(`calendar_sync:meeting:${organizationId}:${b}`),
    ),
  )
  for (const uid of unique) {
    await acquireMeetingLock(trx, organizationId, uid)
  }
}

export async function acquireInteractionLock(
  trx: EntityManager,
  interactionId: string,
): Promise<void> {
  await acquireAdvisoryXactLock(trx, `calendar_sync:interaction:${interactionId}`)
}

export async function acquireInteractionLocksOrdered(
  trx: EntityManager,
  interactionIds: readonly string[],
): Promise<void> {
  const unique = [...new Set(interactionIds.filter(Boolean))].sort((first, second) => (first < second ? -1 : first > second ? 1 : 0))
  for (const id of unique) {
    await acquireInteractionLock(trx, id)
  }
}

export async function acquireAttendeeLock(
  trx: EntityManager,
  organizationId: string,
  emailHash: string,
): Promise<void> {
  await acquireAdvisoryXactLock(trx, `calendar_sync:attendee:${organizationId}:${emailHash}`)
}

export async function acquireExpandLock(
  trx: EntityManager,
  masterLinkId: string,
): Promise<void> {
  await acquireAdvisoryXactLock(trx, `calendar_sync:expand:${masterLinkId}`)
}

export async function assertReadCommitted(trx: EntityManager): Promise<void> {
  const conn = typeof trx.getConnection === 'function' ? trx.getConnection() : null
  if (!conn || typeof conn.execute !== 'function') return
  const rows = (await conn.execute(`select current_setting('transaction_isolation') as level`, [], 'all', trx.getTransactionContext?.())) as Array<{
    level?: string
  }>
  const level = rows?.[0]?.level
  if (level && level.toLowerCase() !== 'read committed') {
    throw new CalendarFenceLostError(
      'isolation_level',
      `[internal] calendar_sync requires READ COMMITTED transaction isolation, got ${level}`,
    )
  }
}

export type LeaseFenceSpec = {
  kind: 'lease'
  connectionId: string
  tenantId: string
  owner: string
  epoch: string
  generation: string
  forNoKeyUpdateChannel?: boolean
}

export type WorkFenceSpec = {
  kind: 'work'
  connectionId: string
  tenantId: string
  generation: string
  forNoKeyUpdateChannel?: boolean
}

export type HubFenceSpec = LeaseFenceSpec | WorkFenceSpec

export async function checkHubFence(
  trx: EntityManager,
  spec: HubFenceSpec,
): Promise<{ connection: CalendarConnection; channelId: string }> {
  const conn = typeof trx.getConnection === 'function' ? trx.getConnection() : null
  let connection: CalendarConnection | null = null

  if (conn && typeof conn.execute === 'function') {
    const sql =
      spec.kind === 'lease'
        ? `select id, channel_id, lease_epoch, channel_generation, status from calendar_sync_connections
           where id = ? and tenant_id = ? and sync_lease_owner = ? and lease_epoch = ?
             and status = 'active' and deleted_at is null
           for share`
        : `select id, channel_id, lease_epoch, channel_generation, status from calendar_sync_connections
           where id = ? and tenant_id = ? and status = 'active' and deleted_at is null
           for share`
    const params =
      spec.kind === 'lease'
        ? [spec.connectionId, spec.tenantId, spec.owner, spec.epoch]
        : [spec.connectionId, spec.tenantId]
    const rows = (await conn.execute(sql, params, 'all', trx.getTransactionContext?.())) as Array<{
      id: string
      channel_id: string
      channel_generation: string
    }>
    if (!rows || rows.length === 0) {
      throw new CalendarFenceLostError(
        spec.kind === 'lease' ? 'lease_lost' : 'connection_inactive',
      )
    }
    const row = rows[0]
    if (spec.kind === 'work' && String(row.channel_generation) !== String(spec.generation)) {
      throw new CalendarFenceLostError('generation_mismatch')
    }
    const channel = spec.forNoKeyUpdateChannel
      ? await readChannelForUpdate(trx, row.channel_id, spec.tenantId)
      : await readChannelForShare(trx, row.channel_id, spec.tenantId)
    if (
      !channel ||
      channel.deletedAt != null ||
      !channel.isActive ||
      channel.status !== 'connected' ||
      String(channel.lifecycleGeneration) !== String(spec.generation)
    ) {
      throw new CalendarFenceLostError('generation_mismatch')
    }
    connection = await trx.findOne(CalendarConnection, { id: spec.connectionId, tenantId: spec.tenantId })
    if (!connection) {
      throw new CalendarFenceLostError('connection_inactive')
    }
    return { connection, channelId: row.channel_id }
  }

  // Fallback for unit-test mocked EntityManagers without raw SQL execution
  connection = await trx.findOne(CalendarConnection, {
    id: spec.connectionId,
    tenantId: spec.tenantId,
    status: 'active',
    deletedAt: null,
  })
  if (!connection) {
    throw new CalendarFenceLostError(spec.kind === 'lease' ? 'lease_lost' : 'connection_inactive')
  }
  if (
    spec.kind === 'lease' &&
    (connection.syncLeaseOwner !== spec.owner || String(connection.leaseEpoch) !== String(spec.epoch))
  ) {
    throw new CalendarFenceLostError('lease_lost')
  }
  if (String(connection.channelGeneration) !== String(spec.generation)) {
    throw new CalendarFenceLostError('generation_mismatch')
  }
  return { connection, channelId: connection.channelId }
}
