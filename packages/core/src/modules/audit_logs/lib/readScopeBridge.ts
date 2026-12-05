import { normalizeReadScopeData, type ReadScope } from '@open-mercato/shared/lib/auth/readScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { AccessLogService } from '@open-mercato/core/modules/audit_logs/services/accessLogService'
import type {
  AccessLogScopedFilters,
  ActionLogScopedFilters,
} from '@open-mercato/core/modules/audit_logs/data/validators'
const bridgeLogger = createLogger('audit_logs').child({ component: 'read-scope-bridge' })
const warnedServiceKeys = new Set<string>()

type ListPage<Item> = { items: Item[]; total: number; page: number; pageSize: number; totalPages: number }
type ActionLogPage = Awaited<ReturnType<ActionLogService['list']>>
type AccessLogPage = Awaited<ReturnType<AccessLogService['list']>>

export type ActionLogReadService = Pick<ActionLogService, 'list'> & Partial<Pick<ActionLogService, 'listScoped' | 'count'>>
export type AccessLogReadService = Pick<AccessLogService, 'list'> & Partial<Pick<AccessLogService, 'listScoped'>>

type LegacyIds = { tenantId?: string; organizationIds: readonly string[] | null }

function emptyPage<Item>(filters: { page?: number; pageSize?: number; limit?: number }): ListPage<Item> {
  return { items: [], total: 0, page: filters.page ?? 1, pageSize: filters.pageSize ?? filters.limit ?? 50, totalPages: 1 }
}

function legacyIdsOf(scope: ReadScope): LegacyIds | null {
  const data = normalizeReadScopeData(scope)
  if (data.kind === 'none') return null
  return {
    tenantId: data.kind === 'tenant' ? data.tenantId : undefined,
    organizationIds: data.organizations.kind === 'some' ? data.organizations.ids : null,
  }
}

function definitionDepth(service: object, method: string): number {
  let depth = 0
  let current: object | null = service
  while (current) {
    if (Object.prototype.hasOwnProperty.call(current, method)) return depth
    current = Object.getPrototypeOf(current)
    depth += 1
  }
  return Number.POSITIVE_INFINITY
}

/**
 * True when the service can be called through `listScoped`: it has the method, and no
 * deprecated method (`list`, or for action logs also `count`) is defined closer to the
 * instance than `listScoped`. A subclass at any depth of the class chain that customizes
 * a deprecated method but inherits `listScoped` would otherwise lose its override silently.
 */
function canUseListScoped(
  service: { listScoped?: unknown },
  legacyMethods: readonly string[],
): boolean {
  if (typeof service.listScoped !== 'function') return false
  const scopedDepth = definitionDepth(service, 'listScoped')
  return legacyMethods.every((method) => definitionDepth(service, method) >= scopedDepth)
}

function warnLegacyFallback(serviceKey: string): void {
  if (warnedServiceKeys.has(serviceKey)) return
  warnedServiceKeys.add(serviceKey)
  bridgeLogger.warn(
    'Audit-log service has no usable listScoped; reading through the deprecated list. Add listScoped before list is removed (no earlier than 0.13.0).',
    { serviceKey },
  )
}

/**
 * Reads action logs through `listScoped`, or through the deprecated `list` when
 * the registered `actionLogService` does not provide a usable `listScoped` (an app that
 * replaced or subclassed the service). Removed together with `list` / `count`.
 */
export async function listActionLogsWithReadScope(
  service: ActionLogReadService,
  scope: ReadScope,
  filters: ActionLogScopedFilters,
): Promise<ActionLogPage> {
  if (canUseListScoped(service, ['list', 'count']) && service.listScoped) return service.listScoped(scope, filters)
  warnLegacyFallback('actionLogService')
  const ids = legacyIdsOf(scope)
  if (!ids) return emptyPage(filters)
  if (ids.organizationIds && ids.organizationIds.length > 1) return emptyPage(filters)
  return service.list({ ...filters, tenantId: ids.tenantId, organizationId: ids.organizationIds?.[0] })
}

/**
 * Reads access logs through `listScoped`, or through the deprecated `list` when
 * the registered `accessLogService` does not provide a usable `listScoped`. Removed together
 * with `list`.
 */
export async function listAccessLogsWithReadScope(
  service: AccessLogReadService,
  scope: ReadScope,
  filters: AccessLogScopedFilters,
): Promise<AccessLogPage> {
  if (canUseListScoped(service, ['list']) && service.listScoped) return service.listScoped(scope, filters)
  warnLegacyFallback('accessLogService')
  const ids = legacyIdsOf(scope)
  if (!ids) return emptyPage(filters)
  const organizationIds = ids.organizationIds
  return service.list({
    ...filters,
    tenantId: ids.tenantId,
    organizationId: organizationIds && organizationIds.length === 1 ? organizationIds[0] : undefined,
    organizationIds: organizationIds && organizationIds.length > 1 ? [...organizationIds] : undefined,
  })
}
