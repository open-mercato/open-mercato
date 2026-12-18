import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
<<<<<<< HEAD
import { PRIVACY_RESOURCE_KIND } from './constants'
=======
import { getSelectedOrganizationFromRequest, resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isAllOrganizationsSelection } from '@open-mercato/core/modules/directory/constants'
import {
  PRIVACY_RESOURCE_KIND,
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_SCHEDULE_FEATURE,
  PRIVACY_TENANT_PURGE_FEATURE,
  type PrivacyOperationKind,
} from './constants'
>>>>>>> 31efdfd2cb (fix(platform,ui): bundle 8 privacy, email diagnostics, mutation-guard, workflow, content, and UI fixes (#12983))
import { PrivacyRequest } from '../data/entities'
import { resolveTrustedProxyDepth } from './ip'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import {
  isDataExitSubjectError,
  type DataExitSubjectError,
  type DataExitSubjectActor,
  type DataExitSubjectScope,
} from '../../../lib/data-exit-subject-contract'
import { PRIVACY_ERROR_MESSAGES, PrivacyRequestError, isPrivacyRequestError, type PrivacyErrorCode } from './errors'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim())
}

export type RbacLike = {
  loadAcl(userId: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
  resolveFeatureOrganizationAccess?(
    userId: string,
    features: readonly string[],
    scope: { tenantId: string | null },
  ): Promise<{
    unrestricted: boolean
    filterOrganizationIds?: (candidates: ReadonlyArray<{ id: string; ancestorIds?: string[] | null }>) => string[]
    allowedOrganizationIds?: readonly string[] | null
    organizationIds?: readonly string[] | null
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

export async function privacyIntakeValidationError(
  error: z.ZodError | 'missing-idempotency-key',
): Promise<Response> {
  const { translate } = await resolveTranslations()
  const fieldErrors = error === 'missing-idempotency-key'
    ? { idempotencyKey: [translate('privacy.errors.idempotency_key_required', 'Idempotency-Key header is required.')] }
    : error.flatten((issue) => {
        const message = getZodIssueTranslation(issue)
        if (message) return translate(message.key, message.fallback)
        switch (issue.path[0]) {
          case 'subjectRef':
          case 'controllerReference':
            return translate('privacy.errors.intake_identity_invalid', 'Check the subject or controller reference.')
          case 'idempotencyKey':
            return translate('privacy.errors.idempotency_key_invalid', 'Provide an idempotency key between 1 and 128 characters.')
          default:
            return issue.message
        }
      }).fieldErrors
  return jsonNoStore({
    error: translate('privacy.errors.validation_failed', PRIVACY_ERROR_MESSAGES.validation_failed),
    code: 'validation_failed',
    fieldErrors,
  }, 422)
}

export async function handlePrivacyRouteError(error: unknown): Promise<Response> {
  if (isPrivacyRequestError(error)) {
    const { translate } = await resolveTranslations()
    const fallback = error.message || PRIVACY_ERROR_MESSAGES[error.code] || error.code
    const message = translate(`privacy.errors.${error.code}`, fallback)
    return jsonNoStore({ error: message, code: error.code, ...(error.details ?? {}) }, error.status)
  }
  if (isDataExitSubjectError(error)) {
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

async function loadTenantOrganizationCandidates(
  container: AwilixContainer,
  tenantId: string,
): Promise<Array<{ id: string; ancestorIds: string[] | null }>> {
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em) return []
  try {
    const rows = (await em
      .fork()
      .getConnection()
      .execute(
        'select id, ancestor_ids as "ancestorIds" from organizations where tenant_id = ? and deleted_at is null',
        [tenantId],
      )) as Array<{ id: string; ancestorIds?: string[] | null }>
    return rows.map((row) => ({
      id: String(row.id),
      ancestorIds: Array.isArray(row.ancestorIds) ? row.ancestorIds.map(String) : null,
    }))
  } catch {
    return []
  }
}

export async function resolveScopedOrganizations(
  container: AwilixContainer,
  rbac: RbacLike,
  userId: string,
  tenantId: string | null,
  aclOrganizations: string[] | null,
  requiredFeatures: readonly string[],
  isSuperAdmin: boolean,
): Promise<string[] | null> {
  if (isSuperAdmin) return null
  if (
    requiredFeatures.length > 0 &&
    tenantId &&
    typeof rbac.resolveFeatureOrganizationAccess === 'function'
  ) {
    const featureAccess = await rbac.resolveFeatureOrganizationAccess(userId, requiredFeatures, { tenantId })
    if (featureAccess.unrestricted) return aclOrganizations
    let narrowed: readonly string[] | null = null
    if (typeof featureAccess.filterOrganizationIds === 'function') {
      const candidates = await loadTenantOrganizationCandidates(container, tenantId)
      narrowed = featureAccess.filterOrganizationIds(candidates)
    } else if (Array.isArray(featureAccess.allowedOrganizationIds)) {
      narrowed = featureAccess.allowedOrganizationIds
    } else if (Array.isArray(featureAccess.organizationIds)) {
      narrowed = featureAccess.organizationIds
    } else {
      // Fail closed when feature access is restricted and cannot be narrowed.
      return []
    }
    return aclOrganizations === null
      ? [...narrowed]
      : aclOrganizations.filter((orgId) => narrowed!.includes(orgId))
  }
  return aclOrganizations
}

export async function resolvePrivacyStaffRequest(
  req: Request,
  requiredFeatures: readonly string[],
  options?: { useInboxOrganization?: boolean },
): Promise<{ ok: true; ctx: PrivacyStaffRequestContext } | { ok: false; response: Response }> {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.sub) {
    return { ok: false, response: await privacyApiError('unauthorized', 401) }
  }
  const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
  const rbac = container.resolve('rbacService') as RbacLike
  let organizationId = auth.orgId ?? null
  if (options?.useInboxOrganization && !auth.isApiKey) {
    const inboxScope = await resolvePrivacyInboxOrganization(container, auth, req, requiredFeatures)
    if (!inboxScope) {
      return { ok: false, response: await privacyApiError('scope_forbidden', 403) }
    }
    organizationId = inboxScope.organizationId
  }
  const acl = await rbac.loadAcl(auth.sub, {
    tenantId: auth.tenantId ?? null,
    organizationId,
  })
  const isSuperAdmin = acl.isSuperAdmin && !auth.isApiKey
  if (!auth.tenantId && !isSuperAdmin) {
    return { ok: false, response: await privacyApiError('scope_forbidden', 403) }
  }
  const allowedOrganizationIds = await resolveScopedOrganizations(
    container,
    rbac,
    auth.sub,
    auth.tenantId ?? null,
    acl.organizations,
    requiredFeatures,
    isSuperAdmin,
  )
  const actor: DataExitSubjectActor = {
    userId: auth.sub,
    tenantId: auth.tenantId ?? null,
    organizationId,
    isSuperAdmin,
    features: acl.features,
    allowedOrganizationIds,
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

export async function resolvePrivacyInboxOrganization(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  request: Parameters<typeof getSelectedOrganizationFromRequest>[0],
  requiredFeatures: readonly string[] = ['privacy.requests.view'],
): Promise<{ organizationId: string | null } | null> {
  const { organizationId, scope, outsideScope, allowedOrganizationIds } = await resolveFeatureCheckContext({
    container,
    auth,
    request,
    requiredFeatures,
  })
  if (outsideScope || scope.selectionRejected || scope.filterIds?.length === 0 || allowedOrganizationIds?.length === 0) {
    return null
  }
  const allOrganizations = isAllOrganizationsSelection(getSelectedOrganizationFromRequest(request))
  return { organizationId: allOrganizations ? null : organizationId }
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

export const DEFAULT_PRIVACY_JSON_MAX_BYTES = 64 * 1024

export async function readStrictJsonBody(
  req: Request,
  options: { allowEmpty?: boolean; maxBytes?: number } = {},
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const maxBytes = options.maxBytes ?? DEFAULT_PRIVACY_JSON_MAX_BYTES
  const contentLengthHeader = req.headers.get('content-length')?.trim()
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false, response: await privacyApiError('payload_too_large', 413) }
    }
  }

  let rawText: string
  try {
    if (req.body && typeof req.body.getReader === 'function') {
      const reader = req.body.getReader()
      const chunks: Uint8Array[] = []
      let totalBytes = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined)
            return { ok: false, response: await privacyApiError('payload_too_large', 413) }
          }
          chunks.push(value)
        }
      } finally {
        try {
          reader.releaseLock()
        } catch {
          // Reader may already be released or closed.
        }
      }
      rawText = Buffer.concat(chunks, totalBytes).toString('utf8')
    } else {
      rawText = await req.text()
      if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
        return { ok: false, response: await privacyApiError('payload_too_large', 413) }
      }
    }
  } catch {
    return { ok: false, response: await privacyApiError('validation_failed', 422) }
  }
  const trimmed = rawText.trim()
  if (!trimmed) {
    if (options.allowEmpty) return { ok: true, body: {} }
    return { ok: false, response: await privacyApiError('validation_failed', 422) }
  }
  try {
    return { ok: true, body: JSON.parse(trimmed) }
  } catch {
    return { ok: false, response: await privacyApiError('validation_failed', 422) }
  }
}

export function verifyPortalSameOrigin(
  req: Request,
  options: { isSafeMethod?: boolean } = {},
): boolean {
  const origin = req.headers.get('origin')?.trim()
  const referer = req.headers.get('referer')?.trim()
  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase()
  const parsedUrl = new URL(req.url)
  const allowedOrigins = new Set<string>([parsedUrl.origin])
  const hostHeader = req.headers.get('host')?.trim()
  if (hostHeader && !hostHeader.includes(',') && !hostHeader.includes('/')) {
    try {
      allowedOrigins.add(new URL(`${parsedUrl.protocol}//${hostHeader}`).origin)
    } catch {
      // Ignore malformed Host header
    }
  }

  const trustProxyDepth = resolveTrustedProxyDepth()
  if (trustProxyDepth > 0) {
    const pickTrustedHop = (rawHeader: string | null): string | undefined => {
      if (!rawHeader) return undefined
      const parts = rawHeader.split(',').map((entry) => entry.trim()).filter(Boolean)
      const idx = parts.length - trustProxyDepth
      return idx >= 0 ? parts[idx] : undefined
    }
    const forwardedHost = pickTrustedHop(req.headers.get('x-forwarded-host'))
    const forwardedProto = pickTrustedHop(req.headers.get('x-forwarded-proto'))
    if (forwardedHost) {
      const proto = forwardedProto === 'http' || forwardedProto === 'https'
        ? `${forwardedProto}:`
        : parsedUrl.protocol
      try {
        allowedOrigins.add(new URL(`${proto}//${forwardedHost}`).origin)
      } catch {
        // Ignore malformed proxy header
      }
    }
  }

  if (secFetchSite === 'cross-site') {
    return false
  }

  if (origin) {
    try {
      return allowedOrigins.has(new URL(origin).origin)
    } catch {
      return false
    }
  }
  if (referer) {
    try {
      return allowedOrigins.has(new URL(referer).origin)
    } catch {
      return false
    }
  }
  if (options.isSafeMethod) {
    return true
  }
  // Browser fetch/XHR mutations send Origin; non-browser callers must provide matching Origin or a non-empty Bearer token.
  const authHeader = req.headers.get('authorization')?.trim() ?? ''
  return /^bearer\s+\S+$/i.test(authHeader)
}

export async function resolvePrivacyPortalRequest(
  req: Request,
  options: { verifyOrigin?: boolean; isSafeMethod?: boolean } = {},
): Promise<{ ok: true; ctx: PrivacyPortalRequestContext } | { ok: false; response: Response }> {
  if (options.verifyOrigin && !verifyPortalSameOrigin(req, { isSafeMethod: options.isSafeMethod })) {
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
    if (blocked) {
      const headers = new Headers(blocked.headers)
      for (const [k, v] of Object.entries(NO_STORE_HEADERS)) {
        headers.set(k, v)
      }
      return Response.json({ error: message, code: 'rate_limited' }, { status: blocked.status || 429, headers })
    }
  }
  return null
}

export async function resolveActorCurrentAccess(
  container: AwilixContainer,
  input: {
    userId: string | null
    tenantId: string
    organizationId: string | null
    isApiKey: boolean
    requiredFeatures?: readonly string[]
  },
): Promise<DataExitSubjectActor | null> {
  if (!input.userId) return null
  const rbac = tryResolve<RbacLike>(container, 'rbacService')
  if (!rbac) return null
  const acl = await rbac.loadAcl(input.userId, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
  const isSuperAdmin = acl.isSuperAdmin && !input.isApiKey
  const allowedOrganizationIds = await resolveScopedOrganizations(
    container,
    rbac,
    input.userId,
    input.tenantId,
    acl.organizations,
    input.requiredFeatures ?? [],
    isSuperAdmin,
  )
  return {
    userId: input.userId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    isSuperAdmin,
    features: acl.features,
    allowedOrganizationIds,
    isApiKey: input.isApiKey,
  }
}

export async function resolveRequestGuardScope(
  ctx: PrivacyStaffRequestContext,
  requestId: string,
): Promise<{ tenantId: string; organizationId: string | null }> {
  if (isValidUuid(requestId)) {
    try {
      const where: Record<string, unknown> = { id: requestId, deletedAt: null }
      if (!ctx.actor.isSuperAdmin || ctx.actor.isApiKey) {
        if (ctx.actor.tenantId) where.tenantId = ctx.actor.tenantId
      }
      const existing = await ctx.em.fork().findOne(PrivacyRequest, where, { fields: ['id', 'tenantId', 'organizationId'] })
      if (existing && canActorAccessScope(ctx.actor, { tenantId: existing.tenantId, organizationId: existing.organizationId ?? null })) {
        return { tenantId: existing.tenantId, organizationId: existing.organizationId ?? null }
      }
    } catch {
      // Fall back to actor scope if lookup fails (service handles 404/scope cleanly).
    }
  }
  return { tenantId: ctx.actor.tenantId ?? '', organizationId: ctx.actor.organizationId ?? null }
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
      selectedOrganizationId: ctx.actor.organizationId ?? null,
      organizationIds: ctx.actor.allowedOrganizationIds ? [...ctx.actor.allowedOrganizationIds] : null,
    },
  })
  return result
}
