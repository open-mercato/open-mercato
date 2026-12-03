import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { normalizeReadScopeData, type ReadScope } from '@open-mercato/shared/lib/auth/readScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { AccessLogService } from '@open-mercato/core/modules/audit_logs/services/accessLogService'
import type {
  AccessLogScopedFilters,
  ActionLogScopedFilters,
} from '@open-mercato/core/modules/audit_logs/data/validators'

type ResolvedAuth = NonNullable<AuthContext>

/**
 * Fail closed on tenant scope for audit-log reads.
 *
 * `audit_logs.view_tenant` only widens visibility WITHIN a tenant, so cross-tenant reads
 * must be gated on `isSuperAdmin`, never on the caller's tenant being empty: a tenant-less
 * principal (unscoped API key or global account) holding `view_tenant` otherwise drops the
 * tenant, organization and actor predicates at once and reads decrypted action-log rows for
 * every tenant in the instance (issues #3817, #3818).
 *
 * Plain truthiness is deliberate — it matches the `if (parsed.tenantId)` predicate guard in
 * ActionLogService/AccessLogService, so every value that would skip it is rejected here.
 */
export function requireResolvedTenantScope(auth: ResolvedAuth): NextResponse | null {
  if (auth.tenantId || isSuperAdminAuth(auth)) return null
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
}

const VIEW_TENANT_FEATURES = ['audit_logs.view_tenant'] as const
const organizationIdSchema = z.string().uuid()

/**
 * Decide whether the caller may read other actors' audit-log rows.
 *
 * `audit_logs.view_tenant` must hold for the organization the query actually reads, so the
 * check runs against the organization left after `?organizationId=` narrowing, not the
 * caller's default one. A read with no organization predicate covers every organization of
 * the tenant, and a feature check without an organization is satisfied by a grant that is
 * limited to some organizations. Such a read therefore widens actor visibility only for a
 * grant that is not organization-restricted; otherwise the caller keeps its own rows.
 *
 * The `isSuperAdmin` flag on the auth context is not consulted: it is also set for a
 * super-admin role that is limited to some organizations. A principal without a tenant has
 * no organization grant to compare against and keeps the plain feature result.
 *
 * A request-supplied organization id that is not a UUID never reaches RBAC; the list schema
 * rejects it.
 */
export async function canViewTenantAuditLogs(input: {
  rbac: Pick<RbacService, 'userHasAllFeatures' | 'resolveFeatureOrganizationAccess'>
  auth: ResolvedAuth
  organizationId: string | null | undefined
  requestedOrganizationId?: string | null
}): Promise<boolean> {
  const { rbac, auth } = input
  const organizationId = input.organizationId ?? null
  const tenantId = auth.tenantId ?? null
  const fromRequest = organizationId !== null && organizationId === input.requestedOrganizationId
  if (fromRequest && !organizationIdSchema.safeParse(organizationId).success) return false
  const granted = await rbac.userHasAllFeatures(auth.sub, [...VIEW_TENANT_FEATURES], { tenantId, organizationId })
  if (!granted || organizationId || !tenantId) return granted
  const access = await rbac.resolveFeatureOrganizationAccess(auth.sub, VIEW_TENANT_FEATURES, { tenantId })
  return access.unrestricted
}

const bridgeLogger = createLogger('audit_logs').child({ component: 'read-scope-bridge' })
const warnedServiceKeys = new Set<string>()

type ListPage<Item> = { items: Item[]; total: number; page: number; pageSize: number; totalPages: number }
type ActionLogPage = Awaited<ReturnType<ActionLogService['list']>>
type AccessLogPage = Awaited<ReturnType<AccessLogService['list']>>

export type ActionLogReadService = Pick<ActionLogService, 'list'> & Partial<Pick<ActionLogService, 'listScoped'>>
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

/**
 * True when the service can be called through `listScoped`: it has the method and does not
 * customize only the deprecated `list` (a subclass overriding `list` but inheriting
 * `listScoped` would otherwise lose its override without an error).
 */
function canUseListScoped(
  service: { list: unknown; listScoped?: unknown },
  base: { prototype: { list: unknown; listScoped: unknown } },
): boolean {
  if (typeof service.listScoped !== 'function') return false
  const overridesListOnly = service.list !== base.prototype.list && service.listScoped === base.prototype.listScoped
  return !overridesListOnly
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
 * Reads action logs for a route through `listScoped`, or through the deprecated `list` when
 * the registered `actionLogService` does not provide a usable `listScoped` (an app that
 * replaced or subclassed the service). Removed together with `list` / `count`.
 */
export async function listActionLogsWithReadScope(
  service: ActionLogReadService,
  scope: ReadScope,
  filters: ActionLogScopedFilters,
): Promise<ActionLogPage> {
  if (canUseListScoped(service, ActionLogService) && service.listScoped) return service.listScoped(scope, filters)
  warnLegacyFallback('actionLogService')
  const ids = legacyIdsOf(scope)
  if (!ids) return emptyPage(filters)
  if (ids.organizationIds && ids.organizationIds.length > 1) return emptyPage(filters)
  return service.list({ ...filters, tenantId: ids.tenantId, organizationId: ids.organizationIds?.[0] })
}

/**
 * Reads access logs for a route through `listScoped`, or through the deprecated `list` when
 * the registered `accessLogService` does not provide a usable `listScoped`. Removed together
 * with `list`.
 */
export async function listAccessLogsWithReadScope(
  service: AccessLogReadService,
  scope: ReadScope,
  filters: AccessLogScopedFilters,
): Promise<AccessLogPage> {
  if (canUseListScoped(service, AccessLogService) && service.listScoped) return service.listScoped(scope, filters)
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
