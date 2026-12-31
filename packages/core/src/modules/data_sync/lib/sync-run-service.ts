import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { IsolationLevel } from '@mikro-orm/core'
import { findAndCountWithDecryption, findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SyncCursor, SyncRun } from '../data/entities'

const logger = createLogger('data_sync').child({ component: 'sync-run-service' })

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function buildRunSearchFilter(search: string): FilterQuery<SyncRun>[] | null {
  const trimmed = search.trim()
  if (!trimmed) return null
  const pattern = `%${escapeLikePattern(trimmed)}%`
  const conditions: FilterQuery<SyncRun>[] = [
    { integrationId: { $ilike: pattern } },
    { entityType: { $ilike: pattern } },
    { status: { $ilike: pattern } },
  ]
  if (UUID_PATTERN.test(trimmed)) {
    conditions.push({ id: trimmed })
  }
  return conditions
}

type SyncScope = {
  organizationId: string
  tenantId: string
}

export const SYNC_RUN_OVERLAP_MESSAGE = 'A sync run is already in progress for this integration and entity direction'

const SYNC_RUN_OVERLAP_MARKER = Symbol.for('@open-mercato/data_sync/SyncRunOverlapError')

export class SyncRunOverlapError extends Error {
  readonly [SYNC_RUN_OVERLAP_MARKER] = true

  constructor(readonly runId?: string) {
    super(SYNC_RUN_OVERLAP_MESSAGE)
    this.name = 'SyncRunOverlapError'
  }
}

export function isSyncRunOverlapError(error: unknown): error is { runId?: string } {
  return typeof error === 'object' && error !== null &&
    SYNC_RUN_OVERLAP_MARKER in error && error[SYNC_RUN_OVERLAP_MARKER] === true &&
    (!('runId' in error) || error.runId === undefined || typeof error.runId === 'string')
}

async function findRunningOverlap(
  em: EntityManager,
  integrationId: string,
  entityType: string,
  direction: SyncRun['direction'],
  scope: SyncScope,
): Promise<SyncRun | null> {
  const [run] = await findWithDecryption(
    em,
    SyncRun,
    {
      integrationId,
      entityType,
      direction,
      status: { $in: ['pending', 'running'] },
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    { limit: 1 },
    scope,
  )
  return run ?? null
}

export type CursorCommitOptions = {
  /**
   * Mirror the committed cursor into the shared `sync_cursors` row. Defaults to
   * `true`; the engine passes the adapter's `persistsSharedCursor(entityType)`
   * verdict. `false` keeps the cursor on the run row alone.
   */
  persistSharedCursor?: boolean
  /**
   * Fences the write against a concurrent delivery: the run must still be
   * `running` and still sit on this batch count, or the commit throws
   * {@link SyncRunOwnershipConflictError} and rolls back. Omit to keep the
   * unguarded write for callers outside the engine.
   */
  expectedBatchesCompleted?: number
  /**
   * Record already committed adapter writes after cancellation. Requires the
   * batch-count fence. A cancelled run keeps its status and updates only its
   * own cursor, never the shared cursor another run may already have advanced.
   */
  allowCancelled?: boolean
}

/** {@link CursorCommitOptions} minus the fence, which `updateCursor` does not apply. */
export type SharedCursorOption = Pick<CursorCommitOptions, 'persistSharedCursor'>

/**
 * Raised when a batch commit loses the ownership compare-and-swap, meaning
 * another delivery of the same job advanced the run while this worker was
 * streaming.
 *
 * BullMQ guarantees at-least-once delivery: a job whose lock is not renewed is
 * redelivered under the SAME job id, whether the previous worker died or is only
 * blocked. No identity token can tell those apart, so ownership is enforced here
 * — on the write that matters — instead of at claim time. The loser aborts and
 * leaves the run to the worker that is still making progress.
 */
export class SyncRunOwnershipConflictError extends Error {
  constructor(
    readonly runId: string,
    readonly expectedBatchesCompleted: number,
  ) {
    super(`[internal] Sync run ${runId} advanced past batch ${expectedBatchesCompleted} under a concurrent worker`)
    this.name = 'SyncRunOwnershipConflictError'
  }
}

export function createSyncRunService(em: EntityManager) {
  async function resolveCursorRow(run: SyncRun, scope: SyncScope): Promise<SyncCursor | null> {
    return findOneWithDecryption(
      em,
      SyncCursor,
      {
        integrationId: run.integrationId,
        entityType: run.entityType,
        direction: run.direction,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
      undefined,
      scope,
    )
  }

  function applyCursorMutation(
    run: SyncRun,
    cursorRow: SyncCursor | null,
    cursor: string,
    scope: SyncScope,
    persistSharedCursor: boolean,
  ): void {
    run.cursor = cursor
    if (!persistSharedCursor) return
    if (cursorRow) {
      cursorRow.cursor = cursor
    } else {
      em.create(SyncCursor, {
        integrationId: run.integrationId,
        entityType: run.entityType,
        direction: run.direction,
        cursor,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
    }
  }

  return {
    async createRun(input: {
      integrationId: string
      entityType: string
      direction: 'import' | 'export'
      cursor?: string | null
      resolveCursorOnAdmission?: 'shared' | 'resume'
      triggeredBy?: string | null
      progressJobId?: string | null
      jobId?: string | null
      parameters?: Record<string, unknown> | null
    }, scope: SyncScope, prepareProgressJob?: (
      tx: EntityManager,
      deferAfterCommit: (callback: () => void | Promise<void>) => void,
    ) => Promise<string | null>): Promise<SyncRun> {
      const { integrationId, entityType, direction } = input
      const lockKey = `data_sync:run:${JSON.stringify([
        scope.tenantId.toLowerCase(), scope.organizationId.toLowerCase(), integrationId, entityType, direction,
      ])}`
      const afterCommitCallbacks: Array<() => void | Promise<void>> = []
      const deferAfterCommit = (callback: () => void | Promise<void>) => {
        afterCommitCallbacks.push(callback)
      }
      const row = await em.transactional(async (tx) => {
        await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [lockKey])
        const activeRun = await findRunningOverlap(tx, integrationId, entityType, direction, scope)
        if (activeRun) throw new SyncRunOverlapError(activeRun.id)

        let resolvedCursor = input.cursor ?? null
        if (input.resolveCursorOnAdmission === 'shared') {
          const cursorRow = await findOneWithDecryption(
            tx,
            SyncCursor,
            {
              integrationId,
              entityType,
              direction,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
            },
            undefined,
            scope,
          )
          resolvedCursor = cursorRow?.cursor ?? null
        } else if (input.resolveCursorOnAdmission === 'resume') {
          const [latestRun] = await findWithDecryption(
            tx,
            SyncRun,
            {
              integrationId,
              entityType,
              direction,
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              deletedAt: null,
            },
            { orderBy: { createdAt: 'DESC' }, limit: 1 },
            scope,
          )
          resolvedCursor = !latestRun || latestRun.status === 'completed' ? null : (latestRun.cursor ?? null)
        }

        const progressJobId = prepareProgressJob ? await prepareProgressJob(tx, deferAfterCommit) : input.progressJobId
        const created = tx.create(SyncRun, {
          integrationId,
          entityType,
          direction,
          status: 'pending',
          cursor: resolvedCursor,
          initialCursor: resolvedCursor,
          triggeredBy: input.triggeredBy,
          progressJobId,
          jobId: input.jobId,
          parameters: input.parameters ?? null,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
        })
        await tx.persist(created).flush()
        return created
      }, { isolationLevel: IsolationLevel.READ_COMMITTED })
      for (const callback of afterCommitCallbacks) {
        try {
          await callback()
        } catch (error) {
          logger.error('A sync admission after-commit callback failed', { runId: row.id, err: error })
          reportTelemetryError(error, { module: 'data_sync', code: 'data_sync.admission_callback_failed' })
        }
      }
      return row
    },

    async getRun(runId: string, scope: SyncScope, options?: { disableIdentityMap: boolean }): Promise<SyncRun | null> {
      return findOneWithDecryption(
        em,
        SyncRun,
        {
          id: runId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        options,
        scope,
      )
    },

    async listRuns(query: {
      integrationId?: string
      entityType?: string
      direction?: 'import' | 'export'
      status?: string
      search?: string
      page: number
      pageSize: number
    }, scope: SyncScope): Promise<{ items: SyncRun[]; total: number }> {
      const where: FilterQuery<SyncRun> = {
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      }

      if (query.integrationId) where.integrationId = query.integrationId
      if (query.entityType) where.entityType = query.entityType
      if (query.direction) where.direction = query.direction
      if (query.status) where.status = query.status as SyncRun['status']
      if (query.search) {
        const searchConditions = buildRunSearchFilter(query.search)
        if (searchConditions) where.$or = searchConditions
      }

      const [items, total] = await findAndCountWithDecryption(
        em,
        SyncRun,
        where,
        {
          orderBy: { createdAt: 'DESC' },
          limit: query.pageSize,
          offset: (query.page - 1) * query.pageSize,
        },
        scope,
      )

      return { items, total }
    },

    async markStatus(
      runId: string,
      status: SyncRun['status'],
      scope: SyncScope,
      error?: string,
      options?: { expectedStatus: SyncRun['status'] },
    ): Promise<SyncRun | null> {
      const allowedStatuses: SyncRun['status'][] = status === 'running'
        ? ['pending', 'running']
        : status === 'paused'
          ? ['pending', 'running', 'paused']
          : ['pending', 'running', 'paused', status]
      const updated = await em.nativeUpdate(
        SyncRun,
        {
          id: runId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          // A BullMQ stalled-job redelivery may reclaim `running`, while a
          // terminal transition must atomically beat cancellation/failure in a
          // different request EntityManager. No transition can revive or
          // replace a different terminal state.
          status: { $in: options
            ? allowedStatuses.filter((current) => current === options.expectedStatus)
            : allowedStatuses },
        },
        {
          status,
          ...(error !== undefined ? { lastError: error } : {}),
          updatedAt: new Date(),
        },
      )
      if (updated === 0 && (status === 'running' || options)) return null

      const row = await this.getRun(runId, scope)
      if (row && typeof em.refresh === 'function') {
        await em.refresh(row)
      }
      return row
    },

    /**
     * @deprecated Use {@link commitBatchProgress}, which writes counters and
     * cursor in one transaction behind the ownership fence. This method updates
     * counters unfenced, so two deliveries of the same job can lose each other's
     * increments. Kept for external callers only.
     */
    async updateCounts(
      runId: string,
      delta: Partial<Pick<SyncRun, 'createdCount' | 'updatedCount' | 'skippedCount' | 'failedCount' | 'batchesCompleted'>>,
      scope: SyncScope,
    ): Promise<SyncRun | null> {
      const row = await this.getRun(runId, scope)
      if (!row) return null

      row.createdCount += delta.createdCount ?? 0
      row.updatedCount += delta.updatedCount ?? 0
      row.skippedCount += delta.skippedCount ?? 0
      row.failedCount += delta.failedCount ?? 0
      row.batchesCompleted += delta.batchesCompleted ?? 0
      await em.flush()
      return row
    },

    /**
     * @deprecated Use {@link commitBatchProgress}. This method advances the
     * cursor without the ownership fence, so a stale delivery can move the
     * cursor of a run another worker owns. Kept for external callers only.
     *
     * It still takes `persistSharedCursor` despite being deprecated: an external
     * caller advancing the cursor of an opted-out entity type would otherwise
     * create the very `sync_cursors` row the opt-out exists to avoid, and a
     * later incremental run would read it as a start position. The deprecated
     * path has to honour the opt-out for as long as it exists.
     */
    async updateCursor(runId: string, cursor: string, scope: SyncScope, options?: SharedCursorOption): Promise<void> {
      const run = await this.getRun(runId, scope)
      if (!run) return
      const persistSharedCursor = options?.persistSharedCursor ?? true
      const cursorRow = persistSharedCursor ? await resolveCursorRow(run, scope) : null
      await withAtomicFlush(em, [
        () => applyCursorMutation(run, cursorRow, cursor, scope, persistSharedCursor),
      ], { transaction: true })
    },

    /**
     * Commits one batch's counters and cursor in a single transaction.
     *
     * Passing `options.expectedBatchesCompleted` fences the write: the run must
     * still be `running` and still sit on that batch count, or another delivery
     * of the same BullMQ job owns the run and this commit throws
     * `SyncRunOwnershipConflictError` and rolls back. Omitting it keeps the
     * legacy unguarded write for callers outside the engine.
     *
     * `options.persistSharedCursor` is orthogonal to the fence: it decides
     * whether the committed cursor is mirrored into the shared `sync_cursors`
     * row, and the two compose freely — a fenced commit for an opted-out entity
     * type advances the run row alone and still throws on a stale fence.
     *
     * The fence token is `batchesCompleted` rather than `cursor` because it
     * advances by construction on every commit. A cursor is a free-form adapter
     * string that an adapter may legitimately repeat between batches — the
     * Akeneo products adapter does, between its final page and the
     * reconciliation batch that follows it — and a repeated token fences
     * nothing.
     *
     * The guard's `UPDATE` also holds the row lock for the rest of the
     * transaction, so a competing commit blocks here and then re-reads the
     * advanced count instead of interleaving with this one. That is what lets
     * the counters below stay a plain read-modify-write against the snapshot
     * read above: a commit that wins the fence has proven that nothing else
     * landed since it read.
     */
    async commitBatchProgress(
      runId: string,
      delta: Partial<Pick<SyncRun, 'createdCount' | 'updatedCount' | 'skippedCount' | 'failedCount' | 'batchesCompleted'>>,
      cursor: string,
      scope: SyncScope,
      options?: CursorCommitOptions,
    ): Promise<SyncRun | null> {
      const run = await this.getRun(runId, scope)
      if (!run) return null
      const { expectedBatchesCompleted } = options ?? {}
      let persistSharedCursor = options?.persistSharedCursor ?? true
      if (options?.allowCancelled && expectedBatchesCompleted === undefined) {
        throw new Error('[internal] Committing cancelled sync progress requires expectedBatchesCompleted')
      }
      const cursorRow = persistSharedCursor ? await resolveCursorRow(run, scope) : null
      const claimRunOwnership = async () => {
        if ((delta.batchesCompleted ?? 0) < 1) {
          throw new Error(`[internal] A fenced commit for sync run ${runId} must advance batchesCompleted`)
        }
        const ownershipFilter = {
          id: runId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
          batchesCompleted: expectedBatchesCompleted,
        }
        const owned = await em.nativeUpdate(
          SyncRun,
          { ...ownershipFilter, status: 'running' },
          { updatedAt: new Date() },
        )
        if (owned !== 0) return
        if (options?.allowCancelled) {
          const cancelledOwned = await em.nativeUpdate(
            SyncRun,
            { ...ownershipFilter, status: 'cancelled' },
            { updatedAt: new Date() },
          )
          if (cancelledOwned !== 0) {
            run.status = 'cancelled'
            persistSharedCursor = false
            return
          }
        }
        throw new SyncRunOwnershipConflictError(runId, expectedBatchesCompleted ?? 0)
      }
      await withAtomicFlush(em, [
        ...(expectedBatchesCompleted === undefined ? [] : [claimRunOwnership]),
        () => {
          run.createdCount += delta.createdCount ?? 0
          run.updatedCount += delta.updatedCount ?? 0
          run.skippedCount += delta.skippedCount ?? 0
          run.failedCount += delta.failedCount ?? 0
          run.batchesCompleted += delta.batchesCompleted ?? 0
          applyCursorMutation(run, cursorRow, cursor, scope, persistSharedCursor)
        },
      ], { transaction: true })
      return run
    },

    async resolveCursor(integrationId: string, entityType: string, direction: 'import' | 'export', scope: SyncScope): Promise<string | null> {
      const row = await findOneWithDecryption(
        em,
        SyncCursor,
        {
        integrationId,
        entityType,
        direction,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        },
        undefined,
        scope,
      )
      return row?.cursor ?? null
    },

    /**
     * Resume position for an entity type whose adapter opted out of the shared
     * `sync_cursors` row: the cursor of the most recent run, unless that run
     * reached `completed`. A finished walk resumes from `null` so the next run
     * starts over rather than skipping everything an older interrupted run had
     * already passed.
     */
    async resolveResumeCursor(integrationId: string, entityType: string, direction: 'import' | 'export', scope: SyncScope): Promise<string | null> {
      const [run] = await findWithDecryption(
        em,
        SyncRun,
        {
          integrationId,
          entityType,
          direction,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        { orderBy: { createdAt: 'DESC' }, limit: 1 },
        scope,
      )
      if (!run || run.status === 'completed') return null
      return run.cursor ?? null
    },

    /**
     * Clears the run-scoped resume position for an entity type, so the next
     * non-`fullSync` run starts from the beginning. Returns how many runs were
     * cleared.
     *
     * This is the opt-out's equivalent of deleting the shared `sync_cursors`
     * row. An entity type whose adapter returns `false` from
     * `persistsSharedCursor` has no such row, so a reset flow that only deletes
     * `SyncCursor` would leave {@link resolveResumeCursor} returning the cursor
     * of the interrupted run it just reset against — re-importing the tail of a
     * walk instead of the whole thing. Reset flows MUST call this alongside
     * their `SyncCursor` delete; it is a no-op when nothing is interrupted.
     *
     * The `status` filter here selects which rows to clear. It is deliberately
     * NOT the read-side filter {@link resolveResumeCursor} avoids: that method
     * reads the single most recent run whatever its status, precisely so an
     * older interrupted run cannot outlive a later completed walk. Clearing
     * every interrupted run is enough to start fresh either way — if the latest
     * run was interrupted its cursor is now null, and if it completed the resume
     * path already returns null.
     */
    async resetResumePosition(
      integrationId: string,
      entityType: string,
      direction: 'import' | 'export',
      scope: SyncScope,
    ): Promise<number> {
      return em.nativeUpdate(
        SyncRun,
        {
          integrationId,
          entityType,
          direction,
          status: { $ne: 'completed' },
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        { cursor: null, updatedAt: new Date() },
      )
    },

    findRunningOverlap(integrationId: string, entityType: string, direction: 'import' | 'export', scope: SyncScope): Promise<SyncRun | null> {
      return findRunningOverlap(em, integrationId, entityType, direction, scope)
    },
  }
}

export type SyncRunService = ReturnType<typeof createSyncRunService>
