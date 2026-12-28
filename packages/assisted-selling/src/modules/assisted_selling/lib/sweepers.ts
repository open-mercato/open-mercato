import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AssistedSellingThread } from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import { eraseAssistedSellingThread, type AssistedSellingThreadScope } from './retention'
import { resolveEffectiveAssistedSellingSettings } from './settings'

const logger = createLogger('assisted_selling').child({ component: 'sweepers' })

export type AssistedSellingSweepScope = AssistedSellingThreadScope
export type SweepIdleThreadsResult = { closedCount: number }
export type SweepRetentionResult = { erasedCount: number }

const DAY_MS = 24 * 60 * 60 * 1000
const PAGE_SIZE = 200
const MAX_PAGES_PER_TICK = 1000

/**
 * Thrown by `sweepRetention` after it processed every candidate it could, when at least one thread
 * failed to erase, so the job is retried instead of acknowledging expired personal data left behind.
 */
export class AssistedSellingRetentionSweepError extends Error {
  readonly erasedCount: number
  readonly failedThreadIds: string[]

  constructor(erasedCount: number, failedThreadIds: string[], cause: unknown) {
    super(`[internal] [assisted_selling:retention] failed to erase ${failedThreadIds.length} thread(s)`)
    this.name = 'AssistedSellingRetentionSweepError'
    this.erasedCount = erasedCount
    this.failedThreadIds = failedThreadIds
    this.cause = cause
  }
}

function findThreads(em: EntityManager, scope: AssistedSellingSweepScope, where: Record<string, unknown>, options: Record<string, unknown>) {
  return findWithDecryption(
    em,
    AssistedSellingThread,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null, ...where },
    options,
    scope,
  )
}

async function distinctStoreIds(em: EntityManager, scope: AssistedSellingSweepScope, status: 'open' | 'closed'): Promise<string[]> {
  const rows = await findThreads(em, scope, { status }, { fields: ['storeId'] })
  return Array.from(new Set(rows.map((row) => row.storeId)))
}

async function thresholdFor(
  em: EntityManager,
  scope: AssistedSellingSweepScope,
  storeId: string,
  days: (settings: Awaited<ReturnType<typeof resolveEffectiveAssistedSellingSettings>>) => number,
  now: Date,
): Promise<Date> {
  const settings = await resolveEffectiveAssistedSellingSettings(em, { ...scope, storeId })
  return new Date(now.getTime() - days(settings) * DAY_MS)
}

/**
 * Spec §5.10 idle row. The UPDATE repeats `last_activity_at <= threshold` next to `status = 'open'`,
 * so a message landing between the read and the write keeps the thread open; `thread.closed` is
 * emitted only for a row this run closed.
 */
export async function sweepIdleThreads(
  em: EntityManager,
  scope: AssistedSellingSweepScope,
  now: Date = new Date(),
): Promise<SweepIdleThreadsResult> {
  let closedCount = 0
  for (const storeId of await distinctStoreIds(em, scope, 'open')) {
    const threshold = await thresholdFor(em, scope, storeId, (settings) => settings.idleCloseDays, now)
    for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
      const candidates = await findThreads(
        em,
        scope,
        { storeId, status: 'open', lastActivityAt: { $lte: threshold } },
        { fields: ['id'], limit: PAGE_SIZE, orderBy: { id: 'asc' } },
      )
      if (candidates.length === 0) break
      for (const candidate of candidates) {
        const affected = await em.nativeUpdate(
          AssistedSellingThread,
          {
            id: candidate.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            status: 'open',
            deletedAt: null,
            lastActivityAt: { $lte: threshold },
          },
          { status: 'closed', closedAt: now, updatedAt: now },
        )
        if (affected === 0) continue
        closedCount += 1
        try {
          await emitAssistedSellingEvent(
            'assisted_selling.thread.closed',
            { threadId: candidate.id, tenantId: scope.tenantId, organizationId: scope.organizationId, reason: 'idle' },
            { tenantId: scope.tenantId, organizationId: scope.organizationId },
          )
        } catch (error) {
          logger.warn('[assisted_selling:idle-close] failed to emit thread.closed', { threadId: candidate.id, err: error })
          reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.idle_close_emit_failed' })
        }
      }
      if (candidates.length < PAGE_SIZE) break
    }
  }
  return { closedCount }
}

/**
 * Spec §5.10 retention row, through the one erase routine. Continues past a thread that fails and
 * throws `AssistedSellingRetentionSweepError` at the end.
 */
export async function sweepRetention(
  em: EntityManager,
  scope: AssistedSellingSweepScope,
  now: Date = new Date(),
): Promise<SweepRetentionResult> {
  let erasedCount = 0
  const failedThreadIds: string[] = []
  let firstFailure: unknown = null
  for (const storeId of await distinctStoreIds(em, scope, 'closed')) {
    const threshold = await thresholdFor(em, scope, storeId, (settings) => settings.conversationRetentionDays, now)
    for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
      const candidates = await findThreads(
        em,
        scope,
        {
          storeId,
          status: 'closed',
          closedAt: { $lte: threshold },
          ...(failedThreadIds.length > 0 ? { id: { $nin: failedThreadIds } } : {}),
        },
        { fields: ['id'], limit: PAGE_SIZE, orderBy: { id: 'asc' } },
      )
      if (candidates.length === 0) break
      for (const candidate of candidates) {
        try {
          const result = await eraseAssistedSellingThread(em, scope, candidate.id)
          if (result.erased) erasedCount += 1
        } catch (error) {
          failedThreadIds.push(candidate.id)
          firstFailure ??= error
          logger.error('[assisted_selling:retention] failed to erase thread', { threadId: candidate.id, err: error })
          reportTelemetryError(error, { module: 'assisted_selling', code: 'assisted_selling.retention_erase_failed' })
        }
      }
      if (candidates.length < PAGE_SIZE) break
    }
  }
  if (failedThreadIds.length > 0) throw new AssistedSellingRetentionSweepError(erasedCount, failedThreadIds, firstFailure)
  return { erasedCount }
}
