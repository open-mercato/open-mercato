import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { bridgeLegacyGuard, runMutationGuards, type MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { getAllMutationGuardInstances } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { DataExitRun } from '../data/entities'
import {
  canAccessRunScope,
  hasAccessToAllOrganizations,
  resolveTargetTenantId,
  type DataExitAccessContext,
} from './access'

const logger = createLogger('data_exit').child({ component: 'api' })

export const DATA_EXIT_RESOURCE_KIND = 'data_exit.run'

type RbacLike = {
  loadAcl(userId: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
  userHasAllFeatures(userId: string, required: string[], scope: { tenantId: string | null; organizationId: string | null }): Promise<boolean>
}

export type DataExitRequestContext = {
  auth: NonNullable<AuthContext>
  container: AwilixContainer
  em: EntityManager
  rbac: RbacLike
  access: DataExitAccessContext
}

export const DATA_EXIT_ERROR_MESSAGES: Record<string, string> = {
  unauthorized: 'Sign in to continue.',
  tenant_required: 'Select a tenant first.',
  forbidden: 'You do not have permission to export this scope.',
  organization_not_found: 'The organization was not found in this tenant.',
  tenant_not_found: 'The tenant was not found.',
  plain_forbidden: 'You do not have permission to export decrypted (plain) data.',
  not_found: 'The data exit was not found.',
  run_limit: 'A data exit for this scope is already scheduled, queued or running.',
  not_cancellable: 'This data exit has already finished.',
  not_resumable: 'This data exit cannot be resumed.',
  validation_failed: 'Check the highlighted fields.',
  estimate_failed: 'The dry run failed. Try again later.',
  part_expired: 'This archive part expired and was deleted.',
  storage_unavailable: 'The archive storage is unavailable. Try again later.',
}

export async function apiError(code: string, status: number, extra: Record<string, unknown> = {}) {
  const { translate } = await resolveTranslations()
  const message = translate(`data_exit.errors.${code}`, DATA_EXIT_ERROR_MESSAGES[code] ?? code)
  return NextResponse.json({ error: message, code, ...extra }, { status })
}

export async function resolveDataExitRequest(
  req: Request,
): Promise<{ ok: true; ctx: DataExitRequestContext } | { ok: false; response: NextResponse }> {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.sub) return { ok: false, response: await apiError('unauthorized', 401) }
  const container = (await createRequestContainer()) as unknown as AwilixContainer
  const rbac = container.resolve('rbacService') as RbacLike
  const acl = await rbac.loadAcl(auth.sub, { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  if (!auth.tenantId && !acl.isSuperAdmin) return { ok: false, response: await apiError('tenant_required', 400) }
  const em = (container.resolve('em') as EntityManager).fork()
  return {
    ok: true,
    ctx: {
      auth,
      container,
      em,
      rbac,
      access: { tenantId: auth.tenantId ?? null, isSuperAdmin: acl.isSuperAdmin, allowedOrganizationIds: acl.organizations },
    },
  }
}

export async function hasDataExitFeature(ctx: DataExitRequestContext, feature: string): Promise<boolean> {
  return ctx.rbac.userHasAllFeatures(ctx.auth.sub, [feature], {
    tenantId: ctx.auth.tenantId ?? null,
    organizationId: ctx.auth.orgId ?? null,
  })
}

export type NamedRef = { id: string; name: string }

export async function listTenantOrganizations(em: EntityManager, tenantId: string): Promise<NamedRef[]> {
  const rows = (await em
    .getConnection()
    .execute('select id, name from organizations where tenant_id = ? and deleted_at is null order by name asc', [tenantId])) as Array<{
    id: string
    name: string | null
  }>
  return rows.map((row) => ({ id: String(row.id), name: String(row.name ?? row.id) }))
}

export async function listTenantOrganizationIds(em: EntityManager, tenantId: string): Promise<string[]> {
  return (await listTenantOrganizations(em, tenantId)).map((organization) => organization.id)
}

export async function listTenants(em: EntityManager): Promise<NamedRef[]> {
  const rows = (await em
    .getConnection()
    .execute('select id, name from tenants where deleted_at is null order by name asc')) as Array<{ id: string; name: string | null }>
  return rows.map((row) => ({ id: String(row.id), name: String(row.name ?? row.id) }))
}

async function tenantExists(em: EntityManager, tenantId: string): Promise<boolean> {
  const rows = (await em
    .getConnection()
    .execute('select 1 as "found" from tenants where id = ? and deleted_at is null', [tenantId])) as unknown[]
  return rows.length > 0
}

export type ScopeRequest = { tenantId?: string | null; organizationId?: string | null; mode?: 'encrypted' | 'plain' }
export type AuthorizedScope = { tenantId: string; organizationId: string | null }

export async function authorizeScope(
  ctx: DataExitRequestContext,
  request: ScopeRequest,
): Promise<{ ok: true; scope: AuthorizedScope } | { ok: false; response: NextResponse }> {
  const tenantId = resolveTargetTenantId(request.tenantId ?? null, ctx.access)
  if (!tenantId) return { ok: false, response: await apiError(request.tenantId ? 'forbidden' : 'tenant_required', request.tenantId ? 403 : 400) }
  if (tenantId !== ctx.auth.tenantId && !(await tenantExists(ctx.em, tenantId))) {
    return { ok: false, response: await apiError('tenant_not_found', 404) }
  }
  const organizationIds = await listTenantOrganizationIds(ctx.em, tenantId)
  const organizationId = request.organizationId ?? null
  if (organizationId) {
    if (!organizationIds.includes(organizationId)) return { ok: false, response: await apiError('organization_not_found', 404) }
    const allowed = ctx.access.isSuperAdmin || ctx.access.allowedOrganizationIds === null || ctx.access.allowedOrganizationIds.includes(organizationId)
    if (!allowed || !(await hasDataExitFeature(ctx, 'data_exit.export_organization'))) {
      return { ok: false, response: await apiError('forbidden', 403) }
    }
  } else if (!hasAccessToAllOrganizations(ctx.access, organizationIds) || !(await hasDataExitFeature(ctx, 'data_exit.export_tenant'))) {
    return { ok: false, response: await apiError('forbidden', 403) }
  }
  if (request.mode === 'plain' && !(await hasDataExitFeature(ctx, 'data_exit.export_plain'))) {
    return { ok: false, response: await apiError('plain_forbidden', 403) }
  }
  return { ok: true, scope: { tenantId, organizationId } }
}

export async function loadAccessibleRun(ctx: DataExitRequestContext, runId: string): Promise<DataExitRun | null> {
  const run = await ctx.em.findOne(DataExitRun, { id: runId, deletedAt: null })
  if (!run) return null
  const organizationIds = run.organizationId ? [] : await listTenantOrganizationIds(ctx.em, run.tenantId)
  return canAccessRunScope(run, ctx.access, organizationIds) ? run : null
}

export async function authorizeRunAction(
  ctx: DataExitRequestContext,
  run: DataExitRun,
  action: 'cancel' | 'resume' = 'cancel',
): Promise<boolean> {
  if (!(await hasDataExitFeature(ctx, run.organizationId ? 'data_exit.export_organization' : 'data_exit.export_tenant'))) return false
  if (action === 'resume' && run.mode === 'plain') return hasDataExitFeature(ctx, 'data_exit.export_plain')
  return true
}

function userFeatures(auth: NonNullable<AuthContext>): string[] {
  const features = (auth as { features?: unknown }).features
  return Array.isArray(features) ? features.filter((value): value is string => typeof value === 'string') : []
}

export async function runDataExitGuards<T extends Record<string, unknown>>(
  ctx: DataExitRequestContext,
  req: Request,
  input: { resourceId: string; operation: 'create' | 'update'; tenantId: string; organizationId: string | null; payload: T },
): Promise<
  | { ok: true; payload: T; afterSuccess: () => Promise<void> }
  | { ok: false; response: NextResponse }
> {
  const guards: MutationGuard[] = [...getAllMutationGuardInstances()]
  const legacy = bridgeLegacyGuard(ctx.container)
  if (legacy) guards.push(legacy)
  const guardInput = {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    userId: ctx.auth.sub,
    resourceKind: DATA_EXIT_RESOURCE_KIND,
    resourceId: input.resourceId,
    operation: input.operation,
    requestMethod: req.method,
    requestHeaders: req.headers,
  }
  const result = await runMutationGuards(guards, { ...guardInput, mutationPayload: input.payload }, { userFeatures: userFeatures(ctx.auth) })
  if (!result.ok) {
    return { ok: false, response: NextResponse.json(result.errorBody ?? { error: 'blocked' }, { status: result.errorStatus ?? 422 }) }
  }
  return {
    ok: true,
    payload: { ...input.payload, ...(result.modifiedPayload ?? {}) } as T,
    async afterSuccess() {
      for (const callback of result.afterSuccessCallbacks) {
        if (!callback.guard.afterSuccess) continue
        try {
          await callback.guard.afterSuccess({ ...guardInput, metadata: callback.metadata ?? null })
        } catch (error) {
          logger.error('Mutation guard afterSuccess callback failed', { guardId: callback.guard.id, err: error })
        }
      }
    },
  }
}
