import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { PrivacyEraseMode, PrivacyHardDeletePolicy } from '@open-mercato/shared/modules/privacy'
import { DataExitRun } from '../data/entities'
import { isErasureRunKind } from './constants'
import {
  resolveTargetTenantId,
  type DataExitAccessContext,
} from './access'

export const DATA_EXIT_RESOURCE_KIND = 'data_exit.run'

type RbacLike = {
  loadAcl(userId: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
  resolveFeatureOrganizationAccess(
    userId: string,
    required: readonly string[],
    scope: { tenantId: string },
  ): Promise<{
    unrestricted: boolean
    filterOrganizationIds(organizations: readonly TenantOrganization[]): string[]
  }>
}

export type DataExitRequestContext = {
  auth: NonNullable<AuthContext>
  container: AwilixContainer
  em: EntityManager
  rbac: RbacLike
  access: DataExitAccessContext
  organizations: Map<string, Promise<TenantOrganization[]>>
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
  part_expired: 'This archive part expired and is no longer available.',
  storage_unavailable: 'The archive storage is unavailable. Try again later.',
  unknown_identifier_kind: 'No enabled module supports this identifier kind.',
  subject_forbidden: 'You do not have permission to run GDPR subject exports for this scope.',
  erasure_forbidden: 'You do not have permission to run GDPR subject erasure for this scope.',
  plan_stale: 'The erasure preview expired or the underlying data changed. Run a fresh preview and try again.',
  already_in_progress: 'An active erasure run already covers one or more of the selected subjects.',
  blocked: 'This erasure request is blocked by retention rules or protected records.',
  confirmation_mismatch: 'The confirmation phrase does not match.',
  self_approval_forbidden: 'You cannot approve or reject your own erasure request.',
  approval_expired: 'The 72-hour approval window for this erasure request has expired.',
  not_pending_approval: 'This erasure run is no longer awaiting approval.',
  not_retryable: 'Only incomplete or failed erasure runs can be retried.',
  certificate_incomplete: 'The erasure certificate is only available after the run completes.',
  certificate_expired: 'The erasure certificate has expired and its payload was purged.',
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
  const container = (getRequestScopeContainer() ?? await createRequestContainer()) as AwilixContainer
  const rbac = container.resolve('rbacService') as RbacLike
  const acl = await rbac.loadAcl(auth.sub, { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  const isSuperAdmin = acl.isSuperAdmin && !auth.isApiKey
  if (!auth.tenantId && !isSuperAdmin) return { ok: false, response: await apiError('tenant_required', 400) }
  const em = container.resolve<EntityManager>('em')
  return {
    ok: true,
    ctx: {
      auth,
      container,
      em,
      rbac,
      access: { tenantId: auth.tenantId ?? null, isSuperAdmin, allowedOrganizationIds: acl.organizations },
      organizations: new Map(),
    },
  }
}

type NamedRef = { id: string; name: string }

type TenantOrganization = NamedRef & { ancestorIds: string[]; archived: boolean }

export function listTenantOrganizations(ctx: DataExitRequestContext, tenantId: string): Promise<TenantOrganization[]> {
  const cached = ctx.organizations.get(tenantId)
  if (cached) return cached
  const load = ctx.em.getConnection().execute<TenantOrganization[]>(
    'select id, name, ancestor_ids as "ancestorIds", deleted_at is not null as archived from organizations where tenant_id = ? order by name asc',
    [tenantId],
  )
  ctx.organizations.set(tenantId, load)
  return load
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

export async function resolveDataExitScopeAccess(
  ctx: DataExitRequestContext,
  tenantId: string,
  features: readonly string[],
) {
  if (resolveTargetTenantId(tenantId, ctx.access) !== tenantId) {
    return { organizationIds: [], visibleOrganizationIds: new Set<string>(), tenantWide: false }
  }
  const [organizations, featureAccess] = await Promise.all([
    listTenantOrganizations(ctx, tenantId),
    ctx.rbac.resolveFeatureOrganizationAccess(ctx.auth.sub, features, { tenantId }),
  ])
  const organizationIds = organizations.map(({ id }) => id)
  const visibleOrganizationIds = new Set(featureAccess.filterOrganizationIds(organizations))
  const tenantWide = organizationIds.length > 0
    ? organizationIds.every((id) => visibleOrganizationIds.has(id))
    : featureAccess.unrestricted
  return { organizationIds, visibleOrganizationIds, tenantWide }
}

export async function hasScopeFeatures(
  ctx: DataExitRequestContext,
  scope: AuthorizedScope,
  features: readonly string[],
): Promise<boolean> {
  const access = await resolveDataExitScopeAccess(ctx, scope.tenantId, features)
  return scope.organizationId ? access.visibleOrganizationIds.has(scope.organizationId) : access.tenantWide
}

export async function authorizeScope(
  ctx: DataExitRequestContext,
  request: ScopeRequest,
): Promise<{ ok: true; scope: AuthorizedScope } | { ok: false; response: NextResponse }> {
  const tenantId = resolveTargetTenantId(request.tenantId ?? null, ctx.access)
  if (!tenantId) return { ok: false, response: await apiError(request.tenantId ? 'forbidden' : 'tenant_required', request.tenantId ? 403 : 400) }
  if (tenantId !== ctx.auth.tenantId && !(await tenantExists(ctx.em, tenantId))) {
    return { ok: false, response: await apiError('tenant_not_found', 404) }
  }
  const organizationId = request.organizationId ?? null
  const scope = { tenantId, organizationId }
  if (organizationId) {
    const organizations = await listTenantOrganizations(ctx, tenantId)
    if (!organizations.some((organization) => organization.id === organizationId && !organization.archived)) {
      return { ok: false, response: await apiError('organization_not_found', 404) }
    }
  }
  const exportFeature = organizationId ? 'data_exit.export_organization' : 'data_exit.export_tenant'
  if (!(await hasScopeFeatures(ctx, scope, ['data_exit.view', exportFeature]))) {
    return { ok: false, response: await apiError('forbidden', 403) }
  }
  if (request.mode === 'plain' && !(await hasScopeFeatures(ctx, scope, ['data_exit.export_plain']))) {
    return { ok: false, response: await apiError('plain_forbidden', 403) }
  }
  return { ok: true, scope }
}

export async function authorizeSubjectScope(
  ctx: DataExitRequestContext,
  request: { tenantId?: string | null; organizationId?: string | null },
): Promise<{ ok: true; scope: AuthorizedScope } | { ok: false; response: NextResponse }> {
  const tenantId = resolveTargetTenantId(request.tenantId ?? null, ctx.access)
  if (!tenantId) {
    return {
      ok: false,
      response: await apiError(request.tenantId ? 'subject_forbidden' : 'tenant_required', request.tenantId ? 403 : 400),
    }
  }
  if (tenantId !== ctx.auth.tenantId && !(await tenantExists(ctx.em, tenantId))) {
    return { ok: false, response: await apiError('tenant_not_found', 404) }
  }
  const organizationId = request.organizationId ?? null
  const scope = { tenantId, organizationId }
  if (organizationId) {
    const organizations = await listTenantOrganizations(ctx, tenantId)
    if (!organizations.some((organization) => organization.id === organizationId && !organization.archived)) {
      return { ok: false, response: await apiError('organization_not_found', 404) }
    }
  }
  if (!(await hasScopeFeatures(ctx, scope, ['data_exit.subject_export']))) {
    return { ok: false, response: await apiError('subject_forbidden', 403) }
  }
  return { ok: true, scope }
}

export function requiredFeaturesForErasureMode(
  mode: PrivacyEraseMode,
  hardDeletePolicy: PrivacyHardDeletePolicy = 'strict',
): string[] {
  if (mode === 'anonymize') return ['data_exit.subject_anonymize']
  if (hardDeletePolicy === 'fallback_anonymize') {
    return ['data_exit.subject_delete', 'data_exit.subject_anonymize']
  }
  return ['data_exit.subject_delete']
}

export function requiredFeaturesForRun(run: Pick<DataExitRun, 'kind' | 'erasurePolicy'>): string[] {
  if (run.kind === 'subject_anonymize') return ['data_exit.view', 'data_exit.subject_anonymize']
  if (run.kind === 'subject_delete') {
    return [
      'data_exit.view',
      ...requiredFeaturesForErasureMode('hard_delete', run.erasurePolicy ?? 'strict'),
    ]
  }
  return ['data_exit.view']
}

export async function authorizeSubjectIntentScope(
  ctx: DataExitRequestContext,
  request: {
    tenantId?: string | null
    organizationId?: string | null
    intent?: 'export' | 'anonymize' | 'hard_delete'
  },
): Promise<{ ok: true; scope: AuthorizedScope } | { ok: false; response: NextResponse }> {
  const intent = request.intent ?? 'export'
  if (intent === 'export') return authorizeSubjectScope(ctx, request)
  return authorizeErasureScope(ctx, {
    tenantId: request.tenantId,
    organizationId: request.organizationId,
    mode: intent,
    hardDeletePolicy: 'strict',
  })
}

export async function authorizeErasureScope(
  ctx: DataExitRequestContext,
  request: {
    tenantId?: string | null
    organizationId?: string | null
    mode: PrivacyEraseMode
    hardDeletePolicy?: PrivacyHardDeletePolicy
    requireApproval?: boolean
  },
): Promise<{ ok: true; scope: AuthorizedScope } | { ok: false; response: NextResponse }> {
  const tenantId = resolveTargetTenantId(request.tenantId ?? null, ctx.access)
  if (!tenantId) {
    return {
      ok: false,
      response: await apiError(request.tenantId ? 'erasure_forbidden' : 'tenant_required', request.tenantId ? 403 : 400),
    }
  }
  if (tenantId !== ctx.auth.tenantId && !(await tenantExists(ctx.em, tenantId))) {
    return { ok: false, response: await apiError('tenant_not_found', 404) }
  }
  const organizationId = request.organizationId ?? null
  const scope = { tenantId, organizationId }
  if (organizationId) {
    const organizations = await listTenantOrganizations(ctx, tenantId)
    if (!organizations.some((organization) => organization.id === organizationId && !organization.archived)) {
      return { ok: false, response: await apiError('organization_not_found', 404) }
    }
  }
  const required = requiredFeaturesForErasureMode(request.mode, request.hardDeletePolicy ?? 'strict')
  if (request.requireApproval) required.push('data_exit.subject_erasure_approve')
  if (!(await hasScopeFeatures(ctx, scope, required))) {
    return { ok: false, response: await apiError('erasure_forbidden', 403) }
  }
  return { ok: true, scope }
}

type ModuleConfigServiceLike = {
  getRecord?: (
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ) => Promise<{ value: unknown } | null>
  getValue?: <T = unknown>(
    moduleId: string,
    name: string,
    options?: { defaultValue?: T; tenantId?: string | null },
  ) => Promise<T>
}

export async function isTwoPersonErasureApprovalRequired(
  container: AwilixContainer,
  tenantId: string,
): Promise<boolean> {
  const configService = tryResolve<ModuleConfigServiceLike>(container, 'moduleConfigService')
  if (!configService) return false
  try {
    if (typeof configService.getRecord === 'function') {
      const record = await configService.getRecord('data_exit', 'requireTwoPersonErasureApproval', {
        tenantId,
      })
      if (record && typeof record.value === 'boolean') return record.value
    }
    if (typeof configService.getValue === 'function') {
      const value = await configService.getValue<boolean>('data_exit', 'requireTwoPersonErasureApproval', {
        defaultValue: false,
        tenantId,
      })
      return value === true
    }
  } catch {
    // Graceful fallback when config table or service is unavailable in isolated unit tests
  }
  return false
}

export async function loadAccessibleRun(ctx: DataExitRequestContext, runId: string): Promise<DataExitRun | null> {
  if (!ctx.access.isSuperAdmin && !ctx.access.tenantId) return null
  const run = await findOneWithDecryption(
    ctx.em,
    DataExitRun,
    {
      id: runId,
      deletedAt: null,
      ...(!ctx.access.isSuperAdmin && ctx.access.tenantId && { tenantId: ctx.access.tenantId }),
    },
    undefined,
    { tenantId: ctx.access.isSuperAdmin ? undefined : (ctx.access.tenantId ?? undefined) },
  )
  if (!run) return null
  const scope = { tenantId: run.tenantId, organizationId: run.organizationId ?? null }
  const required = requiredFeaturesForRun(run)
  return (await hasScopeFeatures(ctx, scope, required)) ? run : null
}

export async function authorizeRunAction(
  ctx: DataExitRequestContext,
  run: DataExitRun,
  action: 'cancel' | 'resume' | 'retry' = 'cancel',
): Promise<boolean> {
  if (isErasureRunKind(run.kind)) {
    if (action === 'resume') return false
    const mode = run.kind === 'subject_delete' ? 'hard_delete' : 'anonymize'
    const required = requiredFeaturesForErasureMode(mode, run.erasurePolicy ?? 'strict')
    return hasScopeFeatures(ctx, { tenantId: run.tenantId, organizationId: run.organizationId ?? null }, required)
  }
  if (run.kind === 'subject') {
    return hasScopeFeatures(
      ctx,
      { tenantId: run.tenantId, organizationId: run.organizationId ?? null },
      ['data_exit.subject_export'],
    )
  }
  const features = [run.organizationId ? 'data_exit.export_organization' : 'data_exit.export_tenant']
  if (action === 'resume' && run.mode === 'plain') features.push('data_exit.export_plain')
  return hasScopeFeatures(ctx, { tenantId: run.tenantId, organizationId: run.organizationId ?? null }, features)
}

export async function runDataExitGuards<T extends Record<string, unknown>>(
  ctx: DataExitRequestContext,
  req: Request,
  input: { resourceId: string; operation: 'create' | 'update'; tenantId: string; organizationId: string | null; payload: T },
): Promise<
  | { ok: true; payload: T; afterSuccess: () => Promise<void> }
  | { ok: false; response: Response }
> {
  const result = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { userId: ctx.auth.sub, tenantId: input.tenantId, organizationId: input.organizationId },
    input: {
      resourceKind: DATA_EXIT_RESOURCE_KIND,
      resourceId: input.resourceId,
      operation: input.operation,
      mutationPayload: input.payload,
    },
  })
  if (!result.ok) return { ok: false, response: result.response }
  return {
    ok: true,
    payload: { ...input.payload, ...result.modifiedPayload },
    afterSuccess: result.runAfterSuccess,
  }
}
