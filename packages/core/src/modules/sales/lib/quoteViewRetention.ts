import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { QUOTE_VIEW_DEFAULT_RETENTION_DAYS, type QuoteViewScope } from './quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-view-retention' })

export const QUOTE_VIEW_RETENTION_QUEUE = 'sales-quote-view-retention'
export const QUOTE_VIEW_RETENTION_SCHEDULE_ID = '6f1c2b8e-3d4a-4e5f-9a6b-7c8d9e0f1a2b'
export const QUOTE_VIEW_RETENTION_SCHEDULE_CRON = '17 3 * * *'
export const QUOTE_VIEW_RETENTION_BATCH_SIZE = 1000
export const QUOTE_VIEW_RETENTION_MAX_BATCHES_PER_JOB = 20
export const QUOTE_VIEW_ORPHAN_GRACE_DAYS = 30
export const QUOTE_VIEW_PURGE_SLOT_HOURS = 24
export const QUOTE_VIEW_PORTAL_SWEEP_LIMIT = 200
export const QUOTE_VIEW_RETENTION_CONTINUATION_DELAY_MS = 5_000

export type QuoteViewRetentionPayload = {
  tenantId?: string | null
  organizationId?: string | null
  [key: string]: unknown
}

type ResolvableContainer = SoftResolver

let retentionQueue: Queue<QuoteViewRetentionPayload> | null = null

export function getQuoteViewRetentionQueue(): Queue<QuoteViewRetentionPayload> {
  retentionQueue ??= createModuleQueue<QuoteViewRetentionPayload>(QUOTE_VIEW_RETENTION_QUEUE, { concurrency: 1 })
  return retentionQueue
}

function kysely(em: EntityManager): Kysely<Record<string, never>> {
  return em.getKysely<Record<string, never>>()
}

function reportFailure(error: unknown, code: string, attributes?: Record<string, string | number | boolean | undefined>): void {
  getTelemetryRuntime()?.reportError(error, { module: 'sales', code, attributes })
}

export async function enqueueQuoteViewPurge(scope: QuoteViewScope, options: { delayMs?: number } = {}): Promise<void> {
  await getQuoteViewRetentionQueue().enqueue(
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    options.delayMs ? { delayMs: options.delayMs } : undefined,
  )
}

export function buildClaimPurgeSlotStatement(scope: QuoteViewScope): RawBuilder<{ id: string }> {
  return sql<{ id: string }>`
    update sales_quote_customer_settings
    set last_purged_at = now()
    where tenant_id = ${scope.tenantId}::uuid
      and organization_id = ${scope.organizationId}::uuid
      and (
        last_purged_at is null
        or last_purged_at < now() - make_interval(hours => ${sql.lit(QUOTE_VIEW_PURGE_SLOT_HOURS)})
      )
    returning id
  `
}

export async function claimQuoteViewPurgeSlot(em: EntityManager, scope: QuoteViewScope): Promise<boolean> {
  const result = await buildClaimPurgeSlotStatement(scope).execute(kysely(em))
  return result.rows.length > 0
}

export async function maybeEnqueueQuoteViewPurge(em: EntityManager, scope: QuoteViewScope): Promise<void> {
  try {
    if (!(await claimQuoteViewPurgeSlot(em, scope))) return
    await enqueueQuoteViewPurge(scope)
  } catch (error) {
    logger.warn('sales.quote_view.purge_enqueue_failed', { err: error, organizationId: scope.organizationId })
    reportFailure(error, 'sales.quote_view_purge_enqueue_failed')
  }
}

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    description?: string
    scopeType: 'system'
    scheduleType: 'cron'
    scheduleValue: string
    timezone?: string
    targetType: 'queue'
    targetQueue: string
    targetPayload?: Record<string, unknown>
    sourceType: 'module'
    sourceModule: string
  }) => Promise<void>
}

export async function registerQuoteViewRetentionSchedule(container: ResolvableContainer): Promise<boolean> {
  try {
    const scheduler = tryResolve<SchedulerServiceLike>(container, 'schedulerService')
    if (!scheduler || typeof scheduler.register !== 'function') return false
    await scheduler.register({
      id: QUOTE_VIEW_RETENTION_SCHEDULE_ID,
      name: 'Sales — quote view retention',
      description: 'Deletes quote view records older than each organization retention window, and orphaned rows.',
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: QUOTE_VIEW_RETENTION_SCHEDULE_CRON,
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: QUOTE_VIEW_RETENTION_QUEUE,
      sourceType: 'module',
      sourceModule: 'sales',
    })
    return true
  } catch (error) {
    logger.warn('sales.quote_view.schedule_register_failed', { err: error })
    reportFailure(error, 'sales.quote_view_schedule_register_failed')
    return false
  }
}

function batchCount(rows: Array<{ count: number | string }>): number {
  return Number(rows[0]?.count ?? 0)
}

export function buildExpiredVisitsBatchStatement(
  scope: QuoteViewScope,
  retentionDays: number,
  batchSize: number = QUOTE_VIEW_RETENTION_BATCH_SIZE,
): RawBuilder<{ count: number }> {
  return sql<{ count: number }>`
    with batch as materialized (
      select v.id from sales_quote_views as v
      where v.tenant_id = ${scope.tenantId}::uuid
        and v.organization_id = ${scope.organizationId}::uuid
        and v.started_at < now() - make_interval(days => ${retentionDays}::int)
      order by v.started_at asc, v.id asc
      limit ${batchSize}::int
      for update skip locked
    ),
    deleted as (
      delete from sales_quote_views as d
      where d.tenant_id = ${scope.tenantId}::uuid
        and d.organization_id = ${scope.organizationId}::uuid
        and d.id in (select id from batch)
      returning 1
    )
    select count(*)::int as count from deleted
  `
}

export function buildOrphanVisitsBatchStatement(
  scope: QuoteViewScope,
  batchSize: number = QUOTE_VIEW_RETENTION_BATCH_SIZE,
): RawBuilder<{ count: number }> {
  return sql<{ count: number }>`
    with batch as materialized (
      select v.id from sales_quote_views as v
      where v.tenant_id = ${scope.tenantId}::uuid
        and v.organization_id = ${scope.organizationId}::uuid
        and v.started_at < now() - make_interval(days => ${sql.lit(QUOTE_VIEW_ORPHAN_GRACE_DAYS)})
        and not exists (select 1 from sales_quotes as q where q.id = v.quote_id)
        and not exists (
          select 1 from sales_orders as o
          where o.id = v.quote_id or (v.order_id is not null and o.id = v.order_id)
        )
      order by v.started_at asc, v.id asc
      limit ${batchSize}::int
      for update skip locked
    ),
    deleted as (
      delete from sales_quote_views as d
      where d.tenant_id = ${scope.tenantId}::uuid
        and d.organization_id = ${scope.organizationId}::uuid
        and d.id in (select id from batch)
      returning 1
    )
    select count(*)::int as count from deleted
  `
}

export function buildOrphanObjectionsBatchStatement(
  scope: QuoteViewScope,
  batchSize: number = QUOTE_VIEW_RETENTION_BATCH_SIZE,
): RawBuilder<{ count: number }> {
  return sql<{ count: number }>`
    with batch as materialized (
      select o.id from sales_quote_view_objections as o
      where o.tenant_id = ${scope.tenantId}::uuid
        and o.organization_id = ${scope.organizationId}::uuid
        and o.created_at < now() - make_interval(days => ${sql.lit(QUOTE_VIEW_ORPHAN_GRACE_DAYS)})
        and not exists (select 1 from sales_quotes as q where q.id = o.quote_id)
        and not exists (select 1 from sales_orders as so where so.id = o.quote_id)
      order by o.created_at asc, o.id asc
      limit ${batchSize}::int
      for update skip locked
    ),
    deleted as (
      delete from sales_quote_view_objections as d
      where d.tenant_id = ${scope.tenantId}::uuid
        and d.organization_id = ${scope.organizationId}::uuid
        and d.id in (select id from batch)
      returning 1
    )
    select count(*)::int as count from deleted
  `
}

async function drainBatches(
  db: Kysely<Record<string, never>>,
  build: () => RawBuilder<{ count: number }>,
  batchSize: number,
  maxBatches: number,
): Promise<{ deleted: number; exhausted: boolean }> {
  let deleted = 0
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const result = await build().execute(db)
    const count = batchCount(result.rows)
    deleted += count
    if (count < batchSize) return { deleted, exhausted: true }
  }
  return { deleted, exhausted: false }
}

async function loadRetentionDays(db: Kysely<Record<string, never>>, scope: QuoteViewScope): Promise<number> {
  const result = await sql<{ retention_days: number | null }>`
    select retention_days from sales_quote_customer_settings
    where tenant_id = ${scope.tenantId}::uuid and organization_id = ${scope.organizationId}::uuid
  `.execute(db)
  const value = Number(result.rows[0]?.retention_days ?? QUOTE_VIEW_DEFAULT_RETENTION_DAYS)
  return Number.isInteger(value) && value > 0 ? value : QUOTE_VIEW_DEFAULT_RETENTION_DAYS
}

type CustomerUserServiceLike = {
  findById: (id: string, tenantId: string, organizationId?: string | null) => Promise<unknown>
}

export type PortalSweepResult = {
  status: 'skipped' | 'aborted' | 'completed'
  checked: number
  missingUsers: number
  deletedVisits: number
  deletedObjections: number
}

export function buildPortalUserCandidatesStatement(
  scope: QuoteViewScope,
  limit: number = QUOTE_VIEW_PORTAL_SWEEP_LIMIT,
): RawBuilder<{ customer_user_id: string }> {
  return sql<{ customer_user_id: string }>`
    select candidates.customer_user_id from (
      select v.customer_user_id from sales_quote_views as v
      where v.tenant_id = ${scope.tenantId}::uuid
        and v.organization_id = ${scope.organizationId}::uuid
        and v.customer_user_id is not null
      union
      select o.customer_user_id from sales_quote_view_objections as o
      where o.tenant_id = ${scope.tenantId}::uuid
        and o.organization_id = ${scope.organizationId}::uuid
        and o.customer_user_id is not null
    ) as candidates
    order by random()
    limit ${limit}::int
  `
}

export function buildDeletePortalUserRowsStatement(
  scope: QuoteViewScope,
  customerUserIds: string[],
): RawBuilder<{ deleted_visits: number; deleted_objections: number }> {
  return sql<{ deleted_visits: number; deleted_objections: number }>`
    with deleted_visits as (
      delete from sales_quote_views as v
      where v.tenant_id = ${scope.tenantId}::uuid
        and v.organization_id = ${scope.organizationId}::uuid
        and v.customer_user_id = any(${customerUserIds}::uuid[])
      returning 1
    ),
    deleted_objections as (
      delete from sales_quote_view_objections as o
      where o.tenant_id = ${scope.tenantId}::uuid
        and o.organization_id = ${scope.organizationId}::uuid
        and o.customer_user_id = any(${customerUserIds}::uuid[])
      returning 1
    )
    select
      (select count(*)::int from deleted_visits) as deleted_visits,
      (select count(*)::int from deleted_objections) as deleted_objections
  `
}

export async function sweepDeletedPortalUsers(
  em: EntityManager,
  container: ResolvableContainer,
  scope: QuoteViewScope,
): Promise<PortalSweepResult> {
  const service = tryResolve<CustomerUserServiceLike>(container, 'customerUserService')
  if (!service || typeof service.findById !== 'function') {
    return { status: 'skipped', checked: 0, missingUsers: 0, deletedVisits: 0, deletedObjections: 0 }
  }
  const db = kysely(em)
  const candidates = await buildPortalUserCandidatesStatement(scope).execute(db)
  const ids = candidates.rows.map((row) => row.customer_user_id).filter((id): id is string => typeof id === 'string')
  const missing: string[] = []
  for (const id of ids) {
    let user: unknown
    try {
      user = await service.findById(id, scope.tenantId)
    } catch (error) {
      logger.warn('sales.quote_view.portal_sweep_aborted', { err: error, organizationId: scope.organizationId })
      reportFailure(error, 'sales.quote_view_portal_sweep_aborted')
      return { status: 'aborted', checked: ids.length, missingUsers: 0, deletedVisits: 0, deletedObjections: 0 }
    }
    if (user === null) missing.push(id)
  }
  if (!missing.length) {
    return { status: 'completed', checked: ids.length, missingUsers: 0, deletedVisits: 0, deletedObjections: 0 }
  }
  const deleted = await buildDeletePortalUserRowsStatement(scope, missing).execute(db)
  return {
    status: 'completed',
    checked: ids.length,
    missingUsers: missing.length,
    deletedVisits: Number(deleted.rows[0]?.deleted_visits ?? 0),
    deletedObjections: Number(deleted.rows[0]?.deleted_objections ?? 0),
  }
}

export type OrganizationRetentionResult = {
  expiredVisits: number
  orphanVisits: number
  orphanObjections: number
  portalSweep: PortalSweepResult
  needsContinuation: boolean
}

export async function purgeOrganizationQuoteViews(
  em: EntityManager,
  container: ResolvableContainer,
  scope: QuoteViewScope,
  options: { batchSize?: number; maxBatches?: number } = {},
): Promise<OrganizationRetentionResult> {
  const batchSize = options.batchSize ?? QUOTE_VIEW_RETENTION_BATCH_SIZE
  const maxBatches = options.maxBatches ?? QUOTE_VIEW_RETENTION_MAX_BATCHES_PER_JOB
  const db = kysely(em)
  const retentionDays = await loadRetentionDays(db, scope)
  const expired = await drainBatches(db, () => buildExpiredVisitsBatchStatement(scope, retentionDays, batchSize), batchSize, maxBatches)
  const orphanVisits = await drainBatches(db, () => buildOrphanVisitsBatchStatement(scope, batchSize), batchSize, maxBatches)
  const orphanObjections = await drainBatches(db, () => buildOrphanObjectionsBatchStatement(scope, batchSize), batchSize, maxBatches)
  const portalSweep = await sweepDeletedPortalUsers(em, container, scope)
  return {
    expiredVisits: expired.deleted,
    orphanVisits: orphanVisits.deleted,
    orphanObjections: orphanObjections.deleted,
    portalSweep,
    needsContinuation: !expired.exhausted || !orphanVisits.exhausted || !orphanObjections.exhausted,
  }
}

export function buildRetentionScopesStatement(): RawBuilder<{ tenant_id: string; organization_id: string }> {
  return sql<{ tenant_id: string; organization_id: string }>`
    select tenant_id, organization_id from sales_quote_views
    union
    select tenant_id, organization_id from sales_quote_view_objections
  `
}

export async function runQuoteViewRetentionJob(
  payload: QuoteViewRetentionPayload | null | undefined,
  deps: { em: EntityManager; container: ResolvableContainer },
): Promise<void> {
  const tenantId = typeof payload?.tenantId === 'string' ? payload.tenantId : null
  const organizationId = typeof payload?.organizationId === 'string' ? payload.organizationId : null
  if (!tenantId || !organizationId) {
    const scopes = await buildRetentionScopesStatement().execute(kysely(deps.em))
    for (const row of scopes.rows) {
      await enqueueQuoteViewPurge({ tenantId: row.tenant_id, organizationId: row.organization_id })
    }
    logger.info('sales.quote_view.retention_fanout', { organizations: scopes.rows.length })
    return
  }
  const scope = { tenantId, organizationId }
  const result = await purgeOrganizationQuoteViews(deps.em, deps.container, scope)
  logger.info('sales.quote_view.retention_purged', {
    tenantId,
    organizationId,
    expiredVisits: result.expiredVisits,
    orphanVisits: result.orphanVisits,
    orphanObjections: result.orphanObjections,
    portalSweepStatus: result.portalSweep.status,
    portalUsersMissing: result.portalSweep.missingUsers,
    portalVisitsDeleted: result.portalSweep.deletedVisits,
    portalObjectionsDeleted: result.portalSweep.deletedObjections,
  })
  if (result.needsContinuation) {
    await enqueueQuoteViewPurge(scope, { delayMs: QUOTE_VIEW_RETENTION_CONTINUATION_DELAY_MS })
  }
}
