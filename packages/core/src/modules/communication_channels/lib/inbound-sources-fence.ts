import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CommunicationChannel } from '../data/entities'

const logger = createLogger('communication_channels').child({ component: 'inbound-sources-fence' })

/**
 * Ingest fence for the inbound-sources setting
 * (.ai/specs/2026-11-29-channel-inbound-sources.md, D7).
 *
 * Workers ingest messages in batches inside `withInboundSourcesFence`. The
 * fence opens a transaction that reads `inbound_sources_updated_at` with
 * `FOR SHARE` and keeps that lock until the batch has been written; the setting
 * change takes `FOR UPDATE` on the same row. A save therefore waits for every
 * batch already under the fence, and a batch that starts after the save
 * committed sees the new version and writes nothing. The fence transaction is
 * a Kysely transaction, so the ingest's own MikroORM work keeps its own
 * transactions and connections, and that work MUST NOT update or row-lock the
 * `communication_channels` row (it would wait on the fence it runs under).
 *
 * Writers of the setting first take an exclusive transaction advisory lock on
 * the channel (`inboundSourcesWriterLock`) and the fence takes it shared.
 * Advisory locks queue in arrival order, so once a save is waiting, new batches
 * wait behind it instead of starving it with fresh `FOR SHARE` row locks.
 *
 * The fence connection stays idle inside its transaction while the batch runs,
 * so the transaction sets its own explicit `idle_in_transaction_session_timeout`
 * (the pool default would otherwise end it, and release the lock, mid-batch),
 * and a batch stops starting new messages after `batchSize` messages or its
 * time budget, whichever comes first; the caller reopens the fence for the rest.
 * Each holder pins one pooled connection, so holders are capped per process;
 * waiting for a slot holds no connection.
 */

const DEFAULT_MAX_HOLDERS = 4
const DEFAULT_BATCH_SIZE = 10
const DEFAULT_BATCH_BUDGET_MS = 30_000
const DEFAULT_IDLE_TIMEOUT_MS = 600_000
const GLOBAL_SLOTS_KEY = '__openMercatoInboundSourcesFenceSlots__'

type FenceSlots = { active: number; waiters: Array<() => void> }

export interface InboundSourcesFenceControl {
  /**
   * `true` when the batch may ingest one more message (always for the first
   * one, so every batch makes progress); `false` once the batch is full or its
   * time budget is spent.
   */
  canStartMessage(): boolean
}

export type InboundSourcesFenceResult<T> =
  | { current: true; value: T }
  | { current: false; reason: 'changed' | 'missing' }

function advisoryKey(channelId: string): string {
  return `communication_channels:inbound_sources:${channelId}`
}

/**
 * Taken by the setting change inside its transaction, before its `FOR UPDATE`
 * on the channel row: waits for batches already under the fence and makes
 * later batches queue behind the change.
 */
export async function inboundSourcesWriterLock(transaction: EntityManager, channelId: string): Promise<void> {
  await transaction.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [advisoryKey(channelId)])
}

function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function fenceSlots(): FenceSlots {
  const holder = globalThis as unknown as Record<string, FenceSlots | undefined>
  if (!holder[GLOBAL_SLOTS_KEY]) holder[GLOBAL_SLOTS_KEY] = { active: 0, waiters: [] }
  return holder[GLOBAL_SLOTS_KEY] as FenceSlots
}

async function acquireSlot(): Promise<() => void> {
  const slots = fenceSlots()
  const poolMax = positiveIntFromEnv('DB_POOL_MAX', 20)
  const limit = Math.max(1, Math.min(positiveIntFromEnv('OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS', DEFAULT_MAX_HOLDERS), Math.floor(poolMax / 2)))
  if (slots.active >= limit) {
    await new Promise<void>((resolve) => slots.waiters.push(resolve))
  } else {
    slots.active += 1
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const next = slots.waiters.shift()
    if (next) next()
    else slots.active -= 1
  }
}

function createControl(): InboundSourcesFenceControl {
  const batchSize = positiveIntFromEnv('OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE', DEFAULT_BATCH_SIZE)
  const budgetMs = positiveIntFromEnv('OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS', DEFAULT_BATCH_BUDGET_MS)
  const startedAt = Date.now()
  let started = 0
  return {
    canStartMessage() {
      if (started > 0 && (started >= batchSize || Date.now() - startedAt >= budgetMs)) return false
      started += 1
      return true
    },
  }
}

function reportFenceCommitFailure(error: unknown, channelId: string, batchWritten: boolean): void {
  logger.warn(
    batchWritten
      ? 'inbound sources fence transaction ended with an error after its batch was written'
      : 'inbound sources fence transaction ended with an error after it found the setting changed',
    { channelId, err: error },
  )
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'communication_channels',
      code: 'communication_channels.inbound_sources_fence_commit_failed',
      attributes: { channelId },
    })
  } catch {
    logger.warn('could not report an inbound sources fence failure', { channelId })
  }
}

export async function withInboundSourcesFence<T>(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId'>,
  startingVersion: number | null,
  work: (control: InboundSourcesFenceControl) => Promise<T>,
): Promise<InboundSourcesFenceResult<T>> {
  const release = await acquireSlot()
  const state: { outcome: InboundSourcesFenceResult<T> | null } = { outcome: null }
  const idleTimeoutMs = positiveIntFromEnv('OM_CHANNEL_INBOUND_FENCE_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS)
  try {
    const isolated = em.fork({ clear: true, disableContextResolution: true, useContext: false })
    const db = isolated.getKysely() as unknown as Kysely<Record<string, never>>
    await db.transaction().execute(async (transaction) => {
      await sql.raw(`set local idle_in_transaction_session_timeout = ${idleTimeoutMs}`).execute(transaction)
      await sql`select pg_advisory_xact_lock_shared(hashtextextended(${advisoryKey(channel.id)}, 0))`.execute(transaction)
      const result = await sql<{ inbound_sources_updated_at: Date | string | null }>`
        select inbound_sources_updated_at
          from communication_channels
         where id = ${channel.id}
           and tenant_id = ${channel.tenantId}
           and deleted_at is null
         for share`.execute(transaction)
      const row = result.rows[0]
      if (!row) {
        state.outcome = { current: false, reason: 'missing' }
        return
      }
      const stored = row.inbound_sources_updated_at
      const storedVersion = stored === null ? null : new Date(stored).getTime()
      if (storedVersion !== startingVersion) {
        state.outcome = { current: false, reason: 'changed' }
        return
      }
      state.outcome = { current: true, value: await work(createControl()) }
    })
  } catch (error) {
    if (state.outcome === null) throw error
    reportFenceCommitFailure(error, channel.id, state.outcome.current)
  } finally {
    release()
  }
  return state.outcome ?? { current: false, reason: 'missing' }
}
