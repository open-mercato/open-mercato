import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { redactLogData, redactLogString } from '@open-mercato/shared/lib/logger/redact'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { groupableCode } from '@open-mercato/shared/lib/telemetry/error-code'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { ListIntegrationLogsQuery } from '../data/validators'
import { IntegrationLog } from '../data/entities'
import { pruneIntegrationLogs } from './retention'

const logger = createLogger('integrations')

/**
 * The error an `integration_logs` row at `level: 'error'` is reported as.
 *
 * A named type rather than a bare `Error` because every integration failure in
 * the product funnels through one line below: backends that fingerprint on the
 * error class would otherwise group these together with unrelated framework
 * errors. The per-row `code` is what separates them from each other.
 */
export class IntegrationLogError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IntegrationLogError'
  }
}

export type IntegrationLogAnalytics = {
  lastActivityAt: string | null
  totalCount: number
  errorCount: number
  errorRate: number
  dailyCounts: number[]
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}

function buildUtcDayKeys(windowDays: number): string[] {
  const end = startOfUtcDay(new Date())
  const keys: string[] = []
  for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
    const t = new Date(end)
    t.setUTCDate(t.getUTCDate() - offset)
    keys.push(t.toISOString().slice(0, 10))
  }
  return keys
}

type LogInput = {
  integrationId: string
  runId?: string | null
  scopeEntityType?: string | null
  scopeEntityId?: string | null
  level: 'info' | 'warn' | 'error'
  message: string
  code?: string | null
  payload?: Record<string, unknown> | null
}

/**
 * Report an error row outward, so recording it is also reporting it.
 *
 * The row is the durable record; this is the signal. Message, `code` and opaque
 * ids only — `payload` carries the failed item itself and MUST NOT leave the
 * database. Wrapped because observability may never alter behaviour: the row is
 * already flushed by the time this runs, and a telemetry fault degrades to a
 * warning rather than failing the write its caller depends on.
 *
 * The row's own `code` is free-form and written by any module that resolves this
 * service, third-party ones included, so it is narrowed to a fingerprint before
 * it is reported: a code the backend cannot group on is worth less than the
 * catch-all every integration error already shares.
 */
function reportErrorLog(input: LogInput, scope: IntegrationScope): void {
  try {
    getTelemetryRuntime()?.reportError(new IntegrationLogError(input.message), {
      module: 'integrations',
      code: groupableCode(input.code, 'integrations.log_error'),
      attributes: {
        integrationId: input.integrationId,
        runId: input.runId ?? undefined,
        scopeEntityType: input.scopeEntityType ?? undefined,
        scopeEntityId: input.scopeEntityId ?? undefined,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
    })
  } catch (telemetryError) {
    logger.warn('Failed to report an integration error log to telemetry', {
      integrationId: input.integrationId,
      err: telemetryError as Error,
    })
  }
}

const LATEST_LOGS_DEFAULT_LIMIT = 1
const LATEST_LOGS_MAX_LIMIT = 20

function clampLatestLogsLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return LATEST_LOGS_DEFAULT_LIMIT
  return Math.min(Math.max(Math.floor(limit), 1), LATEST_LOGS_MAX_LIMIT)
}

/**
 * @internal Newest-first rows of one integration and scope whose `code` is one of `codes`,
 * optionally narrowed to rows whose `payload.disconnectId` equals `disconnectId` and to rows
 * created at or after `createdFrom`.
 * `limit` defaults to 1 and is clamped to 1–20.
 */
export async function findLatestIntegrationLogsByCodes(
  em: EntityManager,
  integrationId: string,
  codes: readonly string[],
  scope: IntegrationScope,
  options?: { disconnectId?: string; createdFrom?: Date; limit?: number },
): Promise<IntegrationLog[]> {
  if (codes.length === 0) return []
  const where: FilterQuery<IntegrationLog> = {
    integrationId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    code: { $in: [...codes] },
  }
  if (options?.disconnectId !== undefined) where.payload = { disconnectId: options.disconnectId }
  if (options?.createdFrom !== undefined) where.createdAt = { $gte: options.createdFrom }
  return findWithDecryption(
    em,
    IntegrationLog,
    where,
    { orderBy: { createdAt: 'DESC' }, limit: clampLatestLogsLimit(options?.limit) },
    scope,
  )
}

export function createIntegrationLogService(em: EntityManager) {
  type CountFilter = {
    integrationId?: string
    level?: 'info' | 'warn' | 'error'
    runId?: string
    scopeEntityType?: string
    scopeEntityId?: string
    code?: string
    createdFrom?: Date | null
  }

  function scopedFilter(filter: CountFilter, scope: IntegrationScope): FilterQuery<IntegrationLog> {
    const where: FilterQuery<IntegrationLog> = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }
    if (filter.integrationId) where.integrationId = filter.integrationId
    if (filter.level) where.level = filter.level
    if (filter.runId) where.runId = filter.runId
    if (filter.scopeEntityType) where.scopeEntityType = filter.scopeEntityType
    if (filter.scopeEntityId) where.scopeEntityId = filter.scopeEntityId
    if (filter.code) where.code = filter.code
    if (filter.createdFrom) where.createdAt = { $gte: filter.createdFrom }
    return where
  }

  function count(filter: CountFilter, scope: IntegrationScope): Promise<number> {
    return em.count(IntegrationLog, scopedFilter(filter, scope))
  }

  return {
    async write(input: LogInput, scope: IntegrationScope): Promise<IntegrationLog> {
      const sanitizedMessage = redactLogString(input.message)
      const sanitizedPayload = input.payload !== undefined ? redactLogData(input.payload) : undefined
      const row = em.create(IntegrationLog, {
        integrationId: input.integrationId,
        runId: input.runId,
        scopeEntityType: input.scopeEntityType,
        scopeEntityId: input.scopeEntityId,
        level: input.level,
        message: sanitizedMessage,
        code: input.code,
        payload: sanitizedPayload,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })
      await em.persist(row).flush()
      if (input.level === 'error') reportErrorLog({ ...input, message: sanitizedMessage, payload: sanitizedPayload }, scope)
      return row
    },

    scoped(integrationId: string, scope: IntegrationScope) {
      return {
        info: (message: string, payload?: Record<string, unknown>) => this.write({ integrationId, level: 'info', message, payload }, scope),
        warn: (message: string, payload?: Record<string, unknown>) => this.write({ integrationId, level: 'warn', message, payload }, scope),
        error: (message: string, payload?: Record<string, unknown>) => this.write({ integrationId, level: 'error', message, payload }, scope),
      }
    },

    async query(query: ListIntegrationLogsQuery, scope: IntegrationScope): Promise<{ items: IntegrationLog[]; total: number }> {
      const filter = {
        integrationId: query.integrationId,
        level: query.level,
        runId: query.runId,
        scopeEntityType: query.entityType,
        scopeEntityId: query.entityId,
      }
      const items = await findWithDecryption(
        em,
        IntegrationLog,
        scopedFilter(filter, scope),
        {
          orderBy: { createdAt: 'DESC' },
          limit: query.pageSize,
          offset: (query.page - 1) * query.pageSize,
        },
        scope,
      )
      const total = await count(filter, scope)
      return { items, total }
    },

    count,

    async countErrorsByEntity(
      filter: { tenantId: string; scopeEntityType: string; code: string },
      entities: ReadonlyArray<{
        organizationId: string
        integrationId: string
        entityId: string
        createdFrom?: Date | null
      }>,
    ): Promise<Map<string, number>> {
      if (!entities.length) return new Map()
      const rows = await em.getConnection().execute<{ entity_id: string; total: number }[]>(
        `select logs.scope_entity_id as entity_id, count(*)::int as total
         from integration_logs as logs
         join jsonb_to_recordset(?::jsonb) as targets(
           "organizationId" uuid, "integrationId" text, "entityId" uuid, "createdFrom" timestamptz
         ) on logs.organization_id = targets."organizationId"
           and logs.integration_id = targets."integrationId"
           and logs.scope_entity_id = targets."entityId"
           and (targets."createdFrom" is null or logs.created_at >= targets."createdFrom")
         where logs.tenant_id = ? and logs.scope_entity_type = ? and logs.code = ? and logs.level = 'error'
         group by logs.scope_entity_id`,
        [JSON.stringify(entities), filter.tenantId, filter.scopeEntityType, filter.code],
      )
      return new Map(rows.map(row => [row.entity_id, row.total]))
    },

    async pruneOlderThan(days: number, scope: IntegrationScope): Promise<number> {
      const result = await pruneIntegrationLogs({
        em,
        scope,
        retentionDays: days,
        continuationQueue: null,
      })
      return result.affected
    },

    async aggregateAnalytics(
      integrationIds: string[],
      scope: IntegrationScope,
      windowDays = 30,
    ): Promise<Map<string, IntegrationLogAnalytics>> {
      const dayKeys = buildUtcDayKeys(windowDays)
      const windowStartUtc = `${dayKeys[0]}T00:00:00.000Z`

      const empty = (): IntegrationLogAnalytics => ({
        lastActivityAt: null,
        totalCount: 0,
        errorCount: 0,
        errorRate: 0,
        dailyCounts: dayKeys.map(() => 0),
      })

      const result = new Map<string, IntegrationLogAnalytics>()
      for (const id of integrationIds) {
        result.set(id, empty())
      }
      if (integrationIds.length === 0) {
        return result
      }

      const conn = em.getConnection()
      const inList = integrationIds.map(() => '?').join(', ')

      type AggRow = {
        integration_id: string
        last_activity: Date | string | null
        total_count: string | number
        error_count: string | number | null
      }

      const aggRows = await conn.execute<AggRow[]>(
        `select integration_id,
                max(created_at) as last_activity,
                count(*)::int as total_count,
                coalesce(sum(case when level = 'error' then 1 else 0 end), 0)::int as error_count
         from integration_logs
         where organization_id = ? and tenant_id = ?
           and integration_id in (${inList})
           and created_at >= ?
         group by integration_id`,
        [scope.organizationId, scope.tenantId, ...integrationIds, windowStartUtc],
      )

      for (const row of aggRows) {
        const entry = result.get(row.integration_id)
        if (!entry) continue
        const total = Number(row.total_count)
        const errors = Number(row.error_count ?? 0)
        entry.totalCount = total
        entry.errorCount = errors
        entry.errorRate = total > 0 ? errors / total : 0
        if (row.last_activity) {
          const d = row.last_activity instanceof Date ? row.last_activity : new Date(row.last_activity)
          entry.lastActivityAt = d.toISOString()
        }
      }

      type DailyRow = { integration_id: string; day: string | Date; cnt: string | number }

      const dailyRows = await conn.execute<DailyRow[]>(
        `select integration_id,
                (created_at at time zone 'UTC')::date::text as day,
                count(*)::int as cnt
         from integration_logs
         where organization_id = ? and tenant_id = ?
           and integration_id in (${inList})
           and created_at >= ?
         group by integration_id, (created_at at time zone 'UTC')::date`,
        [scope.organizationId, scope.tenantId, ...integrationIds, windowStartUtc],
      )

      const dayIndex = new Map(dayKeys.map((key, index) => [key, index]))
      for (const row of dailyRows) {
        const entry = result.get(row.integration_id)
        if (!entry) continue
        const dayKey = typeof row.day === 'string' ? row.day : row.day.toISOString().slice(0, 10)
        const idx = dayIndex.get(dayKey)
        if (idx === undefined) continue
        entry.dailyCounts[idx] = Number(row.cnt)
      }

      return result
    },
  }
}

export type IntegrationLogService = ReturnType<typeof createIntegrationLogService>
