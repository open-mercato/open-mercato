
import { type Kysely, type QueryExecutorProvider, sql } from 'kysely'
import {
  prepareJob,
  finalizeJob,
  type JobScope,
} from '@open-mercato/core/modules/query_index/lib/jobs'

export const REINDEX_LOCK_KEY = 'reindex_lock'

export type ReindexLockType = 'fulltext' | 'vector'

// Entity type mapping for search reindex jobs
const LOCK_ENTITY_TYPES: Record<ReindexLockType, string> = {
  fulltext: 'search:reindex:fulltext',
  vector: 'search:reindex:vector',
}

// Heartbeat staleness threshold (30 seconds)
const HEARTBEAT_STALE_MS = 30 * 1000
<<<<<<< HEAD
=======
export const REINDEX_HEARTBEAT_MS = HEARTBEAT_STALE_MS / 3
// Keep the generation on the existing lock row. Legacy rows still use their original start timestamp.
const REINDEX_GENERATION_PREFIX = 'reindexing:'

export function reindexGeneration(id: string): string {
  return `${REINDEX_GENERATION_PREFIX}${id}`
}

export function isManagedReindex(generation: string): boolean {
  return generation.startsWith(REINDEX_GENERATION_PREFIX)
}

export {
  REINDEX_HEARTBEAT_MS as FULLTEXT_REINDEX_HEARTBEAT_MS,
  reindexGeneration as fulltextReindexGeneration,
  isManagedReindex as isManagedFulltextReindex,
}

function generationMatches(generation: string) {
  return isManagedReindex(generation)
    ? sql<boolean>`status = ${generation}`
    : sql<boolean>`status not like ${`${REINDEX_GENERATION_PREFIX}%`} and started_at = ${generation}`
}

export function withFulltextReindexTransaction<Result>(
  em: EntityManager,
  tenantId: string,
  run: (transaction: EntityManager) => Promise<Result>,
): Promise<Result> {
  return withReindexTransaction(em, tenantId, 'fulltext', run)
}

export function withReindexTransaction<Result>(
  em: EntityManager,
  tenantId: string,
  type: ReindexLockType,
  run: (transaction: EntityManager) => Promise<Result>,
): Promise<Result> {
  return em.transactional(async (transaction) => {
    const key = `search:${type}-reindex:${tenantId.toLowerCase()}`
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(transaction.getKysely())
    return run(transaction)
  })
}
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))

export type ReindexLockStatus = {
  type: ReindexLockType
  action: string
  startedAt: string
  tenantId: string
  organizationId?: string | null
  processedCount?: number | null
  totalCount?: number | null
}

export type ReindexLockCounts = {
  processedCount: number
  totalCount: number | null
}

type LockCountRow = {
  processed_count?: number | string | null
  total_count?: number | string | null
}

function toLockCounts(row: LockCountRow): ReindexLockCounts {
  return {
    processedCount: Number(row.processed_count ?? 0),
    totalCount: row.total_count == null ? null : Number(row.total_count),
  }
}

function buildScope(
  type: ReindexLockType,
  tenantId: string,
  organizationId?: string | null,
): JobScope {
  return {
    entityType: LOCK_ENTITY_TYPES[type],
    tenantId,
    organizationId: organizationId ?? null,
    partitionIndex: null,
    partitionCount: null,
  }
}

export async function getActiveVectorReindexGeneration(
  db: QueryExecutorProvider,
  tenantId: string,
  organizationId: string | null,
  queuedAt: string,
): Promise<string | null> {
  const { rows: [lock] } = await sql<{ generation: string }>`
    select started_at::text as generation
    from entity_index_jobs
    where entity_type = ${LOCK_ENTITY_TYPES.vector}
      and tenant_id is not distinct from ${tenantId}
      and organization_id is not distinct from ${organizationId}
      and partition_index is null and partition_count is null
      and status not like ${`${REINDEX_GENERATION_PREFIX}%`}
      and finished_at is null and started_at <= ${queuedAt}::timestamptz
  `.execute(db)
  return lock?.generation ?? null
}
<<<<<<< HEAD
=======

export async function getActiveFulltextReindexLock(
  db: QueryExecutorProvider,
  tenantId: string,
  organizationId: string | null,
  options?: { forUpdate: true },
): Promise<string | null> {
  return getActiveReindexLock(db, tenantId, 'fulltext', organizationId, options)
}

export async function getActiveReindexLock(
  db: QueryExecutorProvider,
  tenantId: string,
  type: ReindexLockType,
  organizationId: string | null,
  options?: { forUpdate: true },
): Promise<string | null> {
  const { rows: [lock] } = await sql<{ generation: string; active: boolean }>`
    select case when status like ${`${REINDEX_GENERATION_PREFIX}%`} then status
                else started_at::text end as generation, finished_at is null as active
    from entity_index_jobs
    where entity_type = ${LOCK_ENTITY_TYPES[type]}
      and tenant_id is not distinct from ${tenantId}
      and organization_id is not distinct from ${organizationId}
      and partition_index is null and partition_count is null
    ${options?.forUpdate ? sql`for update` : sql``}
  `.execute(db)
  return lock?.active ? lock.generation : null
}

>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
/**
 * Check if a reindex operation is currently in progress for a specific type.
 * Returns the lock status if active, null if no lock or lock is stale.
 *
 * A delayed queue may still own a stale generation. Only a replacement run
 * under the tenant lock can retire it, never a status read.
 */
export async function getReindexLockStatus(
  db: Kysely<any>,
  tenantId: string,
  options?: { type?: ReindexLockType; reclaimStale?: boolean },
): Promise<ReindexLockStatus | null> {
  const typesToCheck: ReindexLockType[] = options?.type
    ? [options.type]
    : ['fulltext', 'vector']

  for (const lockType of typesToCheck) {
    const entityType = LOCK_ENTITY_TYPES[lockType]

    try {
      const jobs = await db
        .selectFrom('entity_index_jobs')
        .selectAll()
        .where('entity_type', '=', entityType)
        .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
        .where('finished_at', 'is', null)
        .where(sql<boolean>`partition_index is null and partition_count is null`)
        .execute() as Array<{
          id: string
          status?: string | null
          started_at?: Date | string | null
          heartbeat_at?: Date | string | null
          organization_id?: string | null
          processed_count?: number | null
          total_count?: number | null
        }>

      for (const job of jobs) {
        // Check heartbeat staleness
        const heartbeatAt = job.heartbeat_at
          ? new Date(job.heartbeat_at as string | Date).getTime()
          : 0
        const elapsed = Date.now() - heartbeatAt

<<<<<<< HEAD
      // Check heartbeat staleness
      const heartbeatAt = job.heartbeat_at
        ? new Date(job.heartbeat_at as string | Date).getTime()
        : 0
      const elapsed = Date.now() - heartbeatAt

      if (elapsed > HEARTBEAT_STALE_MS) {
        // Auto-cleanup stale lock
        await db
          .updateTable('entity_index_jobs' as any)
          .set({ finished_at: sql`now()` } as any)
          .where('id' as any, '=', job.id)
          .execute()
        continue
      }
=======
        if (elapsed > HEARTBEAT_STALE_MS) {
          if (!options?.reclaimStale) continue
          const retired = await db
            .updateTable('entity_index_jobs')
            .set({ finished_at: sql`now()` })
            .where('id', '=', job.id)
            .where('status', '=', job.status)
            .where('finished_at', 'is', null)
            .where(sql<boolean>`(heartbeat_at is null or heartbeat_at < clock_timestamp() - ${HEARTBEAT_STALE_MS} * interval '1 millisecond')`)
            .executeTakeFirst()
          if (retired.numUpdatedRows > 0) continue
        }
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))

        // started_at comes as string from Kysely, convert if needed
        const startedAtStr = job.started_at
          ? (typeof job.started_at === 'string' ? job.started_at : new Date(job.started_at).toISOString())
          : new Date().toISOString()

<<<<<<< HEAD
      const result = {
        type: lockType,
        action: job.status || 'reindexing',
        startedAt: startedAtStr,
        tenantId,
        organizationId: job.organization_id ?? null,
        processedCount: job.processed_count ?? null,
        totalCount: job.total_count ?? null,
=======
        const result = {
          type: lockType,
          action: job.status && !isManagedReindex(job.status) ? job.status : 'reindexing',
          startedAt: startedAtStr,
          tenantId,
          organizationId: job.organization_id ?? null,
          processedCount: job.processed_count ?? null,
          totalCount: job.total_count ?? null,
        }
        return result
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      }
    } catch (error) {
      if (options?.reclaimStale) throw error
      continue
    }
  }

  return null
}

/**
 * Acquire a reindex lock for a specific type. Returns whether lock was acquired.
 * Fulltext and vector locks are independent - they don't block each other.
 */
export async function acquireReindexLock(
  db: Kysely<any>,
  options: {
    type: ReindexLockType
    action: string
    tenantId: string
    organizationId?: string | null
    totalCount?: number | null
<<<<<<< HEAD
=======
    fulltextGeneration?: string
    generation?: string
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
  },
): Promise<{ acquired: boolean; jobId?: string }> {
  try {
    const existing = await getReindexLockStatus(db, options.tenantId, {
      type: options.type,
      reclaimStale: true,
    })
    if (existing) return { acquired: false }
    const scope = buildScope(
      options.type,
      options.tenantId,
      options.organizationId,
    )
<<<<<<< HEAD
=======
    const generation = options.generation ?? options.fulltextGeneration
    if (generation) {
      await clearBatchCredits(db, options.tenantId, options.type, options.organizationId ?? null)
      // Managed starts hold the tenant advisory lock, including on schemas where the scope index is absent.
      const state = {
        status: generation,
        started_at: sql`clock_timestamp()`,
        heartbeat_at: sql`clock_timestamp()`,
        finished_at: null,
        processed_count: 0,
        total_count: options.totalCount ?? null,
      }
      const updated = await db.updateTable('entity_index_jobs').set(state)
        .where('entity_type', '=', scope.entityType)
        .where(sql<boolean>`tenant_id is not distinct from ${scope.tenantId}`)
        .where(sql<boolean>`organization_id is not distinct from ${scope.organizationId}`)
        .where(sql<boolean>`partition_index is null and partition_count is null`)
        .returning('id').executeTakeFirst()
      if (updated) return { acquired: true, jobId: updated.id }
      const inserted = await db.insertInto('entity_index_jobs').values({
        ...state,
        entity_type: scope.entityType,
        tenant_id: scope.tenantId,
        organization_id: scope.organizationId,
      }).returning('id').executeTakeFirstOrThrow()
      return { acquired: true, jobId: inserted.id }
    }
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
    const jobId = await prepareJob(db, scope, 'reindexing', {
      totalCount: options.totalCount,
    })

    return { acquired: true, jobId: jobId ?? undefined }
  } catch {
    return { acquired: false }
  }
}

async function clearBatchCredits(
  db: QueryExecutorProvider,
  tenantId: string,
  type: ReindexLockType,
  organizationId: string | null,
  generation?: string,
) {
  await sql`delete from entity_index_jobs
    where entity_type = ${LOCK_ENTITY_TYPES[type]}
      and tenant_id is not distinct from ${tenantId}
      and organization_id is not distinct from ${organizationId}
      and partition_index is not null and partition_count is null
      and finished_at is not null
      and ${generation ? sql`status = ${generation}` : sql`status like ${`${REINDEX_GENERATION_PREFIX}%`}`}`.execute(db)
}

export async function claimReindexBatch(
  db: QueryExecutorProvider,
  tenantId: string,
  type: ReindexLockType,
  organizationId: string | null,
  generation: string,
  batchIndex: number,
  count: number,
): Promise<boolean> {
  const { rows } = await sql`
    insert into entity_index_jobs (
      entity_type, tenant_id, organization_id, partition_index, status,
      processed_count, total_count, started_at, heartbeat_at, finished_at
    )
    select entity_type, tenant_id, organization_id, ${batchIndex}, status,
      ${count}, ${count}, started_at, clock_timestamp(), clock_timestamp()
    from entity_index_jobs as run
    where entity_type = ${LOCK_ENTITY_TYPES[type]}
      and tenant_id is not distinct from ${tenantId}
      and organization_id is not distinct from ${organizationId}
      and partition_index is null and partition_count is null
      and status = ${generation} and finished_at is null
      and not exists (
        select 1 from entity_index_jobs as batch
        where batch.entity_type = run.entity_type
          and batch.tenant_id = run.tenant_id
          and batch.organization_id is not distinct from run.organization_id
          and batch.status = run.status and batch.partition_index = ${batchIndex} and batch.partition_count is null
      )
    on conflict do nothing returning id
  `.execute(db)
  return rows.length === 1
}

/**
 * Release the reindex lock for a specific type.
 */
export async function clearReindexLock(
  db: Kysely<any>,
  tenantId: string,
  type: ReindexLockType,
  organizationId?: string | null,
  generation?: string,
): Promise<void> {
  if (generation !== undefined) {
    await db.updateTable('entity_index_jobs')
      .set({ finished_at: sql`clock_timestamp()`, heartbeat_at: sql`clock_timestamp()` })
      .where('entity_type', '=', LOCK_ENTITY_TYPES[type])
      .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${organizationId ?? null}`)
      .where(sql<boolean>`partition_index is null and partition_count is null`)
      .where('finished_at', 'is', null)
<<<<<<< HEAD
      .where(sql<boolean>`started_at::text = ${generation}`)
=======
      .where(generationMatches(generation))
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      .execute()
    if (isManagedReindex(generation)) await clearBatchCredits(db, tenantId, type, organizationId ?? null, generation)
    return
  }
  try {
    const scope = buildScope(type, tenantId, organizationId)
    await finalizeJob(db, scope)
  } catch {
    // Ignore errors when clearing lock
  }
}

/**
 * Update the reindex progress and refresh the heartbeat.
 * Call this periodically during batch processing to prevent stale lock detection.
 *
 * If no active lock exists (e.g., it expired after queue restart), this will
 * recreate the lock so the reindex button stays disabled while processing.
 */
export async function updateReindexProgress(
  db: Kysely<any>,
  tenantId: string,
  type: ReindexLockType,
  processedDelta: number,
  organizationId?: string | null,
): Promise<ReindexLockCounts | null> {
  try {
    const scope = buildScope(type, tenantId, organizationId)
    const entityType = LOCK_ENTITY_TYPES[type]
    const delta = Math.max(0, processedDelta)

    // Try to update existing active job first
    const rows = await db
      .updateTable('entity_index_jobs' as any)
      .set({
        processed_count: sql`coalesce(processed_count, 0) + ${delta}`,
        heartbeat_at: sql`now()`,
      } as any)
      .where('entity_type' as any, '=', entityType)
      .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${organizationId ?? null}`)
      .where('finished_at' as any, 'is', null)
<<<<<<< HEAD
=======
    const scopedUpdate = generation === undefined
      ? update
      : update
        .where(sql<boolean>`partition_index is null and partition_count is null`)
        .where(generationMatches(generation))
    const rows = await scopedUpdate
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      .returning(['processed_count' as any, 'total_count' as any])
      .execute() as LockCountRow[]

    if (rows.length > 0) return toLockCounts(rows[0])

    // If no active lock exists, recreate it
    await prepareJob(db, scope, 'reindexing')
    return null
  } catch (error) {
    if (generation && isManagedReindex(generation) && processedDelta > 0) throw error
    return null
  }
}

/**
 * Record the number of records a queued reindex enqueued on its active lock and return
 * the counts workers have already reported. Workers can finish batches before the
 * enqueueing request knows the total, so the caller uses the returned counts to settle
 * a run whose batches all drained first. Returns null when the lock is no longer active
 * (for example cancelled).
 */
export async function setReindexLockTotal(
  db: Kysely<any>,
  tenantId: string,
  type: ReindexLockType,
  totalCount: number,
  organizationId?: string | null,
): Promise<ReindexLockCounts | null> {
  try {
    const rows = await db
      .updateTable('entity_index_jobs' as any)
      .set({
        total_count: Math.max(0, totalCount),
        heartbeat_at: sql`now()`,
      } as any)
      .where('entity_type' as any, '=', LOCK_ENTITY_TYPES[type])
      .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${organizationId ?? null}`)
      .where('finished_at' as any, 'is', null)
<<<<<<< HEAD
=======
    const scopedUpdate = generation === undefined
      ? update
      : update
        .where(sql<boolean>`partition_index is null and partition_count is null`)
        .where(generationMatches(generation))
    const rows = await scopedUpdate
>>>>>>> 78be099a12 (fix(platform): prevent unintended upgrades, lost edits and premature job completion (#14517) (#14527))
      .returning(['processed_count' as any, 'total_count' as any])
      .execute() as LockCountRow[]
    return rows.length > 0 ? toLockCounts(rows[0]) : null
  } catch {
    return null
  }
}

/**
 * Whether the counts on a reindex lock show that every enqueued record was processed.
 */
export function isReindexLockDrained(counts: ReindexLockCounts | null | undefined): boolean {
  if (!counts || counts.totalCount == null) return false
  return counts.processedCount >= counts.totalCount
}
