import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AccessScopeReportingClosure, AccessScopeReportingLine } from '../data/entities'
import type { AccessScopeReportingLineItem } from '../data/validators'
import {
  ACCESS_SCOPE_ALL_CACHE_TAG,
  buildAccessScopeTenantCacheTag,
  buildAccessScopeUserCacheTag,
} from '../lib/cacheTags'
import { runInAccessScopeCacheTenant } from './cacheContext'
import {
  ACCESS_SCOPE_REPORTING_CYCLE,
  ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED,
  ACCESS_SCOPE_REPORTING_REACH_EXCEEDED,
  ACCESS_SCOPES_CONFIG_MODULE,
  DEFAULT_REPORTING_CAPS,
  MAX_REPORTING_DEPTH_CAP,
  MAX_REPORTING_REACH_CAP,
  normalizeReportingCap,
  planReportingMove,
  REPORTING_DEPTH_CAP_KEY,
  REPORTING_REACH_CAP_KEY,
  type ClosureEdge,
  type ReportingCaps,
} from '../lib/reportingHierarchy'

export type ReportingCapsConfigService = {
  getValue: (
    moduleId: string,
    name: string,
    options?: { defaultValue?: unknown; scope?: { tenantId?: string | null } },
  ) => Promise<unknown>
}

export async function readReportingCaps(
  configService: ReportingCapsConfigService | null | undefined,
  tenantId: string,
): Promise<ReportingCaps> {
  if (!configService) return DEFAULT_REPORTING_CAPS
  try {
    const [depth, reach] = await Promise.all([
      configService.getValue(ACCESS_SCOPES_CONFIG_MODULE, REPORTING_DEPTH_CAP_KEY, {
        defaultValue: DEFAULT_REPORTING_CAPS.depth,
        scope: { tenantId },
      }),
      configService.getValue(ACCESS_SCOPES_CONFIG_MODULE, REPORTING_REACH_CAP_KEY, {
        defaultValue: DEFAULT_REPORTING_CAPS.reach,
        scope: { tenantId },
      }),
    ])
    return {
      depth: normalizeReportingCap(depth, DEFAULT_REPORTING_CAPS.depth, MAX_REPORTING_DEPTH_CAP),
      reach: normalizeReportingCap(reach, DEFAULT_REPORTING_CAPS.reach, MAX_REPORTING_REACH_CAP),
    }
  } catch (error) {
    reportTelemetryError(error, { module: 'access_scopes', code: 'access_scopes.reporting_caps_load_failed' })
    return DEFAULT_REPORTING_CAPS
  }
}

export async function findReportingLine(
  em: EntityManager,
  tenantId: string,
  userId: string,
): Promise<AccessScopeReportingLine | null> {
  return findOneWithDecryption(
    em,
    AccessScopeReportingLine,
    { tenantId, userId, deletedAt: null } as FilterQuery<AccessScopeReportingLine>,
    {},
    { tenantId, organizationId: null },
  )
}

export async function findLiveTenantUserIds(
  em: EntityManager,
  tenantId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  const ids = Array.from(new Set(userIds))
  if (ids.length === 0) return new Set()
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: ids }, tenantId, deletedAt: null } as FilterQuery<User>,
    { fields: ['id'] },
    { tenantId, organizationId: null },
  )
  return new Set(users.map((user) => user.id))
}

function toEdge(row: AccessScopeReportingClosure): ClosureEdge {
  return { ancestorUserId: row.ancestorUserId, descendantUserId: row.descendantUserId, depth: row.depth }
}

async function findClosure(
  em: EntityManager,
  where: FilterQuery<AccessScopeReportingClosure> & { tenantId: string },
): Promise<ClosureEdge[]> {
  const rows = await findWithDecryption(em, AccessScopeReportingClosure, where, {}, { tenantId: where.tenantId, organizationId: null })
  return rows.map(toEdge)
}

async function countReach(em: EntityManager, tenantId: string, ancestorIds: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for (const ancestorId of ancestorIds) {
    counts.set(ancestorId, await em.count(AccessScopeReportingClosure, { tenantId, ancestorUserId: ancestorId }))
  }
  return counts
}

async function reportingError(status: number, code: string, key: string, fallback: string, extra: Record<string, unknown> = {}): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(status, { error: translate(key, fallback), code, ...extra })
}

export async function lockTenantReportingHierarchy(em: EntityManager, tenantId: string): Promise<void> {
  await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`access_scopes:reporting:${tenantId}`])
}

export type ReportingClosureChange = { affectedAncestorIds: string[] }

export async function applyReportingClosureChange(
  em: EntityManager,
  input: { tenantId: string; userId: string; managerUserId: string | null; caps: ReportingCaps },
): Promise<ReportingClosureChange> {
  const { tenantId, userId, managerUserId, caps } = input
  const subtree = await findClosure(em, { tenantId, ancestorUserId: userId })
  const userAncestors = await findClosure(em, { tenantId, descendantUserId: userId })
  const managerAncestors = managerUserId
    ? await findClosure(em, { tenantId, descendantUserId: managerUserId })
    : []
  const newAncestorIds = managerUserId
    ? [managerUserId, ...managerAncestors.map((edge) => edge.ancestorUserId)]
    : []
  const plan = planReportingMove({
    userId,
    managerUserId,
    subtree,
    userAncestors,
    managerAncestors,
    reachOf: await countReach(em, tenantId, newAncestorIds),
    caps,
  })
  if (plan.kind === 'cycle') {
    return reportingError(422, ACCESS_SCOPE_REPORTING_CYCLE, 'access_scopes.errors.reportingCycle', 'This manager reports to the user, directly or indirectly.')
  }
  if (plan.kind === 'depth_exceeded') {
    return reportingError(
      422,
      ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED,
      'access_scopes.errors.reportingDepthExceeded',
      'This change makes the reporting hierarchy deeper than the configured limit.',
      { depth: plan.depth, cap: plan.cap },
    )
  }
  if (plan.kind === 'reach_exceeded') {
    return reportingError(
      422,
      ACCESS_SCOPE_REPORTING_REACH_EXCEEDED,
      'access_scopes.errors.reportingReachExceeded',
      'This change gives a manager more reports than the configured limit.',
      { managerUserId: plan.managerUserId, reach: plan.reach, cap: plan.cap },
    )
  }
  if (plan.removeAncestorIds.length > 0 && plan.removeDescendantIds.length > 0) {
    await em.nativeDelete(AccessScopeReportingClosure, {
      tenantId,
      ancestorUserId: { $in: plan.removeAncestorIds },
      descendantUserId: { $in: plan.removeDescendantIds },
    })
  }
  if (plan.insert.length > 0) {
    await em.insertMany(AccessScopeReportingClosure, plan.insert.map((edge) => ({ tenantId, ...edge })))
  }
  return { affectedAncestorIds: plan.affectedAncestorIds }
}

export function serializeReportingLine(line: AccessScopeReportingLine): AccessScopeReportingLineItem {
  return {
    id: line.id,
    userId: line.userId,
    managerUserId: line.managerUserId,
    source: line.source,
    createdAt: line.createdAt.toISOString(),
    updatedAt: line.updatedAt.toISOString(),
  }
}

export async function listReportingLines(
  em: EntityManager,
  tenantId: string,
  query: { userId?: string; managerUserId?: string; page: number; pageSize: number },
): Promise<{ items: AccessScopeReportingLineItem[]; total: number }> {
  const where: FilterQuery<AccessScopeReportingLine> = {
    tenantId,
    deletedAt: null,
    ...(query.userId ? { userId: query.userId } : {}),
    ...(query.managerUserId ? { managerUserId: query.managerUserId } : {}),
  } as FilterQuery<AccessScopeReportingLine>
  const total = await em.count(AccessScopeReportingLine, where)
  const rows = await findWithDecryption(
    em,
    AccessScopeReportingLine,
    where,
    { orderBy: { userId: 'asc' }, limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
    { tenantId, organizationId: null },
  )
  return { items: rows.map(serializeReportingLine), total }
}

export type ReportingReach = {
  depthCap: number
  cappedDescendantIds: string[] | null
}

export type ReportingReachLoader = (tenantId: string, userId: string) => Promise<ReportingReach>

const REACH_CACHE_PREFIX = 'access_scopes:reporting-reach:v1'
const DEFAULT_TTL_MS = 5 * 60 * 1000

function isReportingReach(value: unknown): value is ReportingReach {
  if (!value || typeof value !== 'object') return false
  const record = value as { depthCap?: unknown; cappedDescendantIds?: unknown }
  return typeof record.depthCap === 'number'
    && (record.cappedDescendantIds === null || Array.isArray(record.cappedDescendantIds))
}

export function buildReportingReachCacheKey(tenantId: string, userId: string): string {
  return `${REACH_CACHE_PREFIX}:${tenantId}:${userId}`
}

export function createReportingReachLoader(deps: {
  resolveEm: () => EntityManager | null | undefined
  resolveConfig?: () => ReportingCapsConfigService | null | undefined
  resolveCache?: () => CacheStrategy | null | undefined
  ttlMs?: number
}): ReportingReachLoader {
  return async (tenantId, userId) => {
    const cache = deps.resolveCache?.() ?? null
    const cacheKey = buildReportingReachCacheKey(tenantId, userId)
    if (cache) {
      const cached = await runInAccessScopeCacheTenant(tenantId, () => cache.get(cacheKey))
      if (isReportingReach(cached)) return cached
    }
    const caps = await readReportingCaps(deps.resolveConfig?.() ?? null, tenantId)
    const em = deps.resolveEm()
    if (!em) throw new Error('[internal] access_scopes reporting reach requires an EntityManager')
    const forked = em.fork()
    const where = { tenantId, ancestorUserId: userId, depth: { $lte: caps.depth } }
    const total = await forked.count(AccessScopeReportingClosure, where)
    let cappedDescendantIds: string[] | null = null
    if (total > caps.reach) {
      const rows = await findWithDecryption(forked, AccessScopeReportingClosure, where, {
        orderBy: { depth: 'asc', descendantUserId: 'asc' },
        limit: caps.reach,
      }, { tenantId, organizationId: null })
      cappedDescendantIds = rows.map((row) => row.descendantUserId)
    }
    const reach: ReportingReach = { depthCap: caps.depth, cappedDescendantIds }
    if (cache) {
      await runInAccessScopeCacheTenant(tenantId, () => cache.set(cacheKey, reach, {
        ttl: deps.ttlMs ?? DEFAULT_TTL_MS,
        tags: [buildAccessScopeTenantCacheTag(tenantId), buildAccessScopeUserCacheTag(userId), ACCESS_SCOPE_ALL_CACHE_TAG],
      }))
    }
    return reach
  }
}
