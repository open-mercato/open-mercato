import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { CommunicationChannel } from '../data/entities'

const logger = createLogger('communication_channels').child({ component: 'inbound-sources-fence' })

/**
 * Ingest fence for the inbound-sources setting
 * (.ai/specs/2026-11-29-channel-inbound-sources.md, D7).
 *
 * Workers ingest a bounded batch of messages inside `withInboundSourcesFence`.
 * The fence opens a transaction that reads `inbound_sources_updated_at` with
 * `FOR SHARE` and keeps that lock until the batch has been written; the
 * setting change takes `FOR UPDATE` on the same row. A save therefore waits for
 * every batch already under the fence, and every batch that starts after the
 * save committed sees the new version and writes nothing. The fence transaction
 * is a Kysely transaction, so the ingest's own MikroORM work never joins it.
 *
 * Each holder pins one pooled connection for the batch, so holders are capped
 * per process (`OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS`); waiting for a slot holds
 * no connection.
 */

const DEFAULT_MAX_HOLDERS = 4
const DEFAULT_BATCH_SIZE = 10
const GLOBAL_SLOTS_KEY = '__openMercatoInboundSourcesFenceSlots__'

type FenceSlots = { active: number; waiters: Array<() => void> }

function positiveIntFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function inboundSourcesFenceBatchSize(): number {
  return positiveIntFromEnv('OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE', DEFAULT_BATCH_SIZE)
}

function fenceSlots(): FenceSlots {
  const holder = globalThis as unknown as Record<string, FenceSlots | undefined>
  if (!holder[GLOBAL_SLOTS_KEY]) holder[GLOBAL_SLOTS_KEY] = { active: 0, waiters: [] }
  return holder[GLOBAL_SLOTS_KEY] as FenceSlots
}

async function acquireSlot(): Promise<() => void> {
  const slots = fenceSlots()
  const limit = positiveIntFromEnv('OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS', DEFAULT_MAX_HOLDERS)
  if (slots.active >= limit) {
    await new Promise<void>((resolve) => slots.waiters.push(resolve))
  }
  slots.active += 1
  let released = false
  return () => {
    if (released) return
    released = true
    slots.active -= 1
    const next = slots.waiters.shift()
    if (next) next()
  }
}

export type InboundSourcesFenceResult<T> = { current: true; value: T } | { current: false }

export async function withInboundSourcesFence<T>(
  em: EntityManager,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId'>,
  startingVersion: number | null,
  work: () => Promise<T>,
): Promise<InboundSourcesFenceResult<T>> {
  const release = await acquireSlot()
  const state: { outcome: InboundSourcesFenceResult<T> | null } = { outcome: null }
  try {
    const db = em.getKysely() as unknown as Kysely<Record<string, never>>
    await db.transaction().execute(async (transaction) => {
      const result = await sql<{ inbound_sources_updated_at: Date | string | null }>`
        select inbound_sources_updated_at
          from communication_channels
         where id = ${channel.id}
           and tenant_id = ${channel.tenantId}
           and deleted_at is null
         for share`.execute(transaction)
      const row = result.rows[0]
      if (!row) {
        state.outcome = { current: false }
        return
      }
      const stored = row.inbound_sources_updated_at
      const storedVersion = stored === null ? null : new Date(stored).getTime()
      if (storedVersion !== startingVersion) {
        state.outcome = { current: false }
        return
      }
      state.outcome = { current: true, value: await work() }
    })
  } catch (error) {
    if (state.outcome === null) throw error
    logger.warn('inbound sources fence transaction ended with an error after its batch was written', {
      channelId: channel.id,
      err: error,
    })
  } finally {
    release()
  }
  return state.outcome ?? { current: false }
}
