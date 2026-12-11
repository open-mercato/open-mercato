import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { PRIVACY_RESOURCE_KIND } from './constants'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import {
  DataExitSubjectError,
  type DataExitSubjectActor,
  type DataExitSubjectScope,
} from '../../../lib/data-exit-subject-contract'
import { PRIVACY_ERROR_MESSAGES, PrivacyRequestError, type PrivacyErrorCode } from './errors'

export type RbacLike = {
  loadAcl(userId: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
}

export type PrivacyStaffRequestContext = {
  auth: NonNullable<AuthContext>
  container: AwilixContainer
  em: EntityManager
  rbac: RbacLike
  actor: DataExitSubjectActor
}

export type PrivacyPortalRequestContext = {
  customerAuth: CustomerAuthContext
  container: AwilixContainer
  em: EntityManager
}

export const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
}

export function jsonNoStore(body: unknown, status: number = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS })
}

export async function privacyApiError(
  code: PrivacyErrorCode,
  status?: number,
  extra: Record<string, unknown> = {},
): Promise<Response> {
  const err = new PrivacyRequestError(code, undefined, status, extra)
  const { translate } = await resolveTranslations()
  const message = translate(`privacy.errors.${code}`, PRIVACY_ERROR_MESSAGES[code] ?? code)
  return jsonNoStore({ error: message, code, ...extra }, err.status)
}

export async function handlePrivacyRouteError(error: unknown): Promise<Response> {
  if (error instanceof PrivacyRequestError) {
    const { translate } = await resolveTranslations()
    const fallback = error.message || PRIVACY_ERROR_MESSAGES[error.code] || error.code
    const message = translate(`privacy.errors.${error.code}`, fallback)
    return jsonNoStore({ error: message, code: error.code, ...(error.details ?? {}) }, error.status)
  }
  if (error instanceof DataExitSubjectError) {
    const mapped = mapDataExitErrorCode(error.code)
    const { translate } = await resolveTranslations()
    const message = translate(`privacy.errors.${mapped}`, error.message || PRIVACY_ERROR_MESSAGES[mapped])
    return jsonNoStore({ error: message, code: mapped, ...(error.details ?? {}) }, error.status)
  }
  throw error
}

function mapDataExitErrorCode(code: DataExitSubjectError['code']): PrivacyErrorCode {
  switch (code) {
    case 'forbidden':
      return 'forbidden'
    case 'scope_forbidden':
      return 'scope_forbidden'
    case 'plan_expired':
      return 'plan_expired'
    case 'invalid_plan':
    case 'plan_mismatch':
      return 'plan_mismatch'
    case 'plan_blocked':
      return 'plan_blocked'
    case 'run_limit':
      return 'run_limit'
    case 'run_not_found':
      return 'not_found'
    case 'erasure_runner_unavailable':
      return 'erasure_runner_unavailable'
    case 'approval_forbidden':
      return 'approval_forbidden'
    case 'approval_invalid':
      return 'approval_invalid'
    case 'retry_unavailable':
      return 'retry_unavailable'
    default:
      return 'validation_failed'
  }
}

export async function resolvePrivacyStaffRequest(
  req: Request,
  requiredFeatures: readonly string[],
): Promise<{ ok: true; ctx: PrivacyStaffRequestContext } | { ok: false; response: Response }> {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.sub) {
    return { ok: false, response: await privacyApiError('unauthorized', 401) }
  }
  const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
  const rbac = container.resolve('rbacService') as RbacLike
  const acl = await rbac.loadAcl(auth.sub, {
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
  })
  const isSuperAdmin = acl.isSuperAdmin && !auth.isApiKey
  if (!auth.tenantId && !isSuperAdmin) {
    return { ok: false, response: await privacyApiError('scope_forbidden', 403) }
  }
  const actor: DataExitSubjectActor = {
    userId: auth.sub,
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
    isSuperAdmin,
    features: acl.features,
    allowedOrganizationIds: isSuperAdmin ? null : acl.organizations,
    isApiKey: Boolean(auth.isApiKey),
  }
  for (const feature of requiredFeatures) {
    if (!actorHasFeature(actor, feature)) {
      return { ok: false, response: await privacyApiError('forbidden', 403, { missingFeature: feature }) }
    }
  }
  const em = container.resolve<EntityManager>('em')
  return {
    ok: true,
    ctx: { auth, container, em, rbac, actor },
  }
}

export function actorHasFeature(actor: DataExitSubjectActor, feature: string): boolean {
  return authorizeFeatures([feature], { grantedFeatures: actor.features, unrestricted: actor.isSuperAdmin && !actor.isApiKey })
}

export function canActorAccessScope(actor: DataExitSubjectActor, scope: DataExitSubjectScope): boolean {
  if (actor.isSuperAdmin && !actor.isApiKey) return true
  if (!actor.tenantId || actor.tenantId !== scope.tenantId) return false
  if (scope.organizationId) {
    return actor.allowedOrganizationIds === null || actor.allowedOrganizationIds.includes(scope.organizationId)
  }
  return actor.allowedOrganizationIds === null
}

export function assertActorScope(actor: DataExitSubjectActor, scope: DataExitSubjectScope): void {
  if (!canActorAccessScope(actor, scope)) {
    throw new PrivacyRequestError('scope_forbidden')
  }
}

export function readExpectedUpdatedAt(req: Request): string | null {
  const header = req.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)?.trim()
  return header && header.length > 0 ? header : null
}

export function readIdempotencyKey(req: Request, bodyKey?: string | null): string | null {
  const header = req.headers.get('idempotency-key')?.trim()
  const candidate = header && header.length > 0 ? header : bodyKey?.trim()
  return candidate && candidate.length > 0 ? candidate.slice(0, 128) : null
}

export function verifyPortalSameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin')?.trim()
  const referer = req.headers.get('referer')?.trim()
  const expectedOrigin = new URL(req.url).origin
  const hostHeader = req.headers.get('x-forwarded-host') || req.headers.get('host')
  const allowedHosts = new Set<string>([new URL(expectedOrigin).host])
  if (hostHeader) allowedHosts.add(hostHeader.split(',')[0].trim())

  if (origin) {
    try {
      return allowedHosts.has(new URL(origin).host)
    } catch {
      return false
    }
  }
  if (referer) {
    try {
      return allowedHosts.has(new URL(referer).host)
    } catch {
      return false
    }
  }
  // Browser fetch/XHR mutations send Origin; non-browser callers must provide matching Origin or explicit Bearer auth.
  return Boolean(req.headers.get('authorization')?.toLowerCase().startsWith('bearer '))
}

export async function resolvePrivacyPortalRequest(
  req: Request,
  options: { verifyOrigin?: boolean } = {},
): Promise<{ ok: true; ctx: PrivacyPortalRequestContext } | { ok: false; response: Response }> {
  if (options.verifyOrigin && !verifyPortalSameOrigin(req)) {
    return { ok: false, response: await privacyApiError('origin_mismatch', 403) }
  }
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) {
    return { ok: false, response: await privacyApiError('unauthorized', 401) }
  }
  const { getCustomerAuthFromRequest } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
  const customerAuth = await getCustomerAuthFromRequest(req)
  if (!customerAuth || !customerAuth.sub || !customerAuth.tenantId || !customerAuth.orgId) {
    return { ok: false, response: await privacyApiError('unauthorized', 401) }
  }
  if (!authorizeFeatures(['portal.privacy_requests.submit'], { grantedFeatures: customerAuth.resolvedFeatures })) {
    return { ok: false, response: await privacyApiError('forbidden', 403) }
  }
  const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
  const em = container.resolve<EntityManager>('em')
  return {
    ok: true,
    ctx: { customerAuth, container, em },
  }
}

export async function enforcePrivacyIntakeRateLimit(
  container: AwilixContainer,
  buckets: Array<{ key: string; points: number; durationSeconds: number; keyPrefix: string }>,
): Promise<Response | null> {
  const rateLimiter = tryResolve<RateLimiterService>(container, 'rateLimiterService')
  if (!rateLimiter) return null
  const { checkRateLimit } = await import('@open-mercato/shared/lib/ratelimit/helpers')
  const { translate } = await resolveTranslations()
  const message = translate('privacy.errors.rate_limited', PRIVACY_ERROR_MESSAGES.rate_limited)
  for (const bucket of buckets) {
    const blocked = await checkRateLimit(
      rateLimiter,
      {
        points: bucket.points,
        duration: bucket.durationSeconds,
        keyPrefix: bucket.keyPrefix,
      },
      bucket.key,
      message,
    )
    if (blocked) return blocked
  }
  return null
}

export async function resolveActorCurrentAccess(
  container: AwilixContainer,
  input: { userId: string | null; tenantId: string; organizationId: string | null; isApiKey: boolean },
): Promise<DataExitSubjectActor | null> {
  if (!input.userId) return null
  const rbac = tryResolve<RbacLike>(container, 'rbacService')
  if (!rbac) return null
  const acl = await rbac.loadAcl(input.userId, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
  const isSuperAdmin = acl.isSuperAdmin && !input.isApiKey
  return {
    userId: input.userId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    isSuperAdmin,
    features: acl.features,
    allowedOrganizationIds: isSuperAdmin ? null : acl.organizations,
    isApiKey: input.isApiKey,
  }
}

export async function runPrivacyGuards<T extends Record<string, unknown>>(
  ctx: PrivacyStaffRequestContext,
  req: Request,
  input: {
    resourceId: string
    operation: 'create' | 'update'
    tenantId: string
    organizationId: string | null
    payload: T
  },
): Promise<{ ok: true; payload: T; afterSuccess: () => Promise<void> } | { ok: false; response: Response }> {
  const result = await runRouteMutationGuards({
    container: ctx.container,
    req,
    auth: { userId: ctx.auth.sub, tenantId: input.tenantId, organizationId: input.organizationId },
    input: {
      resourceKind: PRIVACY_RESOURCE_KIND,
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

export async function executePrivacyCommand<TInput, TResult>(
  ctx: PrivacyStaffRequestContext,
  commandId: string,
  input: TInput,
  fallback: () => Promise<TResult>,
): Promise<TResult> {
  const commandBus = tryResolve<CommandBus>(ctx.container, 'commandBus')
  if (!commandBus) return fallback()
  const { result } = await commandBus.execute<TInput, TResult>(commandId, {
    input,
    ctx: {
      container: ctx.container,
      auth: ctx.auth,
      organizationScope: null,
      selectedOrganizationId: ctx.auth.orgId ?? null,
      organizationIds: ctx.actor.allowedOrganizationIds ? [...ctx.actor.allowedOrganizationIds] : null,
    },
  })
  return result
}
