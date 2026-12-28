import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { DataExitProfile } from '@open-mercato/shared/modules/data-exit'
import type { PrivacyEraseMode, PrivacyHardDeletePolicy } from '@open-mercato/shared/modules/privacy'
import { DataExitRun } from '../data/entities'
import { requiredFeaturesForErasureMode, requiredFeaturesForRun } from './erasureFeatures'
import { isErasureRunKind } from './constants'
import { runProfile } from './gdprReturn'
import { DataExitError } from './tableJsonExporter'
import {
  resolveTargetTenantId,
  type DataExitAccessContext,
} from './access'

export { requiredFeaturesForErasureMode, requiredFeaturesForRun } from './erasureFeatures'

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
  unknown_subject_kind: 'No enabled module supports this subject kind.',
  subject_forbidden: 'You do not have permission to run GDPR subject exports for this scope.',
  erasure_forbidden: 'You do not have permission to run GDPR subject erasure for this scope.',
  erasure_policy_unavailable: 'The erasure approval policy is unavailable. Try again later.',
  plan_stale: 'The erasure preview expired or the underlying data changed. Run a fresh preview and try again.',
  already_in_progress: 'An active erasure run already covers one or more of the selected subjects.',
  blocked: 'This erasure request is blocked by retention rules or protected records.',
  confirmation_mismatch: 'The confirmation phrase does not match.',
  api_key_approval_forbidden: 'API keys cannot approve or reject erasure requests. Sign in as a second administrator.',
  approval_requester_unknown: 'This erasure request has no recorded requester and cannot be approved. Reject or cancel it and submit a new request.',
  self_approval_forbidden: 'You cannot approve or reject your own erasure request.',
  approval_expired: 'The 72-hour approval window for this erasure request has expired.',
  not_pending_approval: 'This erasure run is no longer awaiting approval.',
  not_retryable: 'Only incomplete or failed erasure runs can be retried.',
  certificate_incomplete: 'The erasure certificate is only available after the run completes.',
  certificate_expired: 'The erasure certificate has expired and its payload was purged.',
}

export function isApiKeyAuth(auth: NonNullable<AuthContext>): boolean {
  return auth.isApiKey === true || Boolean(auth.keyId) || auth.sub.trim().toLowerCase().startsWith('api_key:')
}

export function resolveApiKeyOwnerUserId(auth: NonNullable<AuthContext>): string | null {
  const candidate = typeof auth.userId === 'string' ? auth.userId.trim() : ''
  return candidate.length > 0 && !candidate.toLowerCase().startsWith('api_key:') ? candidate : null
}

export async function apiError(code: string, status: number, extra: Record<string, unknown> = {}) {
  const { translate } = await resolveTranslations()
  const message = translate(`data_exit.errors.${code}`, DATA_EXIT_ERROR_MESSAGES[code] ?? code)
  return NextResponse.json({ error: message, code, ...extra }, { status })
}

export async function handleErasureTargetAuthError(error: unknown): Promise<NextResponse | null> {
  if (error instanceof DataExitError && error.code === 'erasure_forbidden') {
    if (error.message && error.message !== 'erasure_forbidden') {
      return NextResponse.json({ error: error.message, code: 'erasure_forbidden' }, { status: 403 })
    }
    return apiError('erasure_forbidden', 403)
  }
  if (error instanceof DataExitError && error.code === 'not_found') {
    if (error.message && error.message !== 'not_found') {
      return NextResponse.json({ error: error.message, code: 'not_found' }, { status: 404 })
    }
    return apiError('not_found', 404)
  }
  return null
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

export type ScopeRequest = {
  tenantId?: string | null
  organizationId?: string | null
  mode?: 'encrypted' | 'plain'
  profile?: DataExitProfile
}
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
  if ((request.mode === 'plain' || request.profile === 'gdpr_return') && !(await hasScopeFeatures(ctx, scope, ['data_exit.export_plain']))) {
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
  if (action === 'resume' && (run.mode === 'plain' || runProfile(run) === 'gdpr_return')) features.push('data_exit.export_plain')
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
