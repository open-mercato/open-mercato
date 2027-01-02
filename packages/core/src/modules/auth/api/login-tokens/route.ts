import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, isSuperAdminAuth, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { loginTokenIssueSchema } from '@open-mercato/core/modules/auth/data/validators'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { sanitizeRedirectPath } from '@open-mercato/core/modules/auth/lib/safeRedirect'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { assertActorCanAccessUserTarget, isUserEffectivelySuperAdmin } from '@open-mercato/core/modules/auth/lib/grantChecks'
import {
  buildLoginTokenExchangePath,
  isLoginTokenFeatureEnabled,
  issueLoginToken,
  resolveLoginTokenSessionExpiresAt,
  resolveLoginTokenTtlSeconds,
} from '@open-mercato/core/modules/auth/lib/loginTokens'
import { canIssueLoginTokenForUser } from '@open-mercato/core/modules/auth/lib/loginTokenAuthority'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { withBasePath } from '@open-mercato/shared/lib/url/basePath'

const logger = createLogger('auth').child({ component: 'login-tokens' })

const issueRateLimitConfig = readEndpointRateLimitConfig('LOGIN_TOKEN_ISSUE', {
  points: 60, duration: 60, blockDuration: 60, keyPrefix: 'login-token-issue',
})

const LOGIN_TOKEN_ISSUE_FEATURE = 'auth.login_tokens.issue'

const REDIRECT_VALIDATION_BASE = 'http://login-token.invalid'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [LOGIN_TOKEN_ISSUE_FEATURE] },
}

const noStoreHeaders = { 'Cache-Control': 'no-store' }

function jsonError(error: string, status: number) {
  return NextResponse.json({ error }, { status, headers: noStoreHeaders })
}

async function apiKeyHasExplicitIssueGrant(
  auth: NonNullable<AuthContext>,
  rbac: RbacService,
  scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
): Promise<boolean> {
  if (!auth.sub) return false
  const acl = await rbac.loadAcl(auth.sub, scope)
  const explicitGrants = (acl?.features ?? []).filter((grant) => grant !== '*' && !grant.endsWith('.*'))
  return authorizeFeatures([LOGIN_TOKEN_ISSUE_FEATURE], { grantedFeatures: explicitGrants })
}

async function resolveCallerIsSuperAdmin(auth: NonNullable<AuthContext>, rbac: RbacService): Promise<boolean> {
  if (isSuperAdminAuth(auth)) return true
  if (auth.isApiKey || !auth.sub) return false
  const acl = await rbac.loadAcl(auth.sub, { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  return acl?.isSuperAdmin === true
}

export async function POST(req: Request, ctx?: { auth?: AuthContext }) {
  const { translate } = await resolveTranslations()
  if (!isLoginTokenFeatureEnabled()) return jsonError(translate('auth.loginTokens.errors.disabled', 'Not found'), 404)

  const auth = ctx?.auth ?? await getAuthFromRequest(req)
  if (!auth) return jsonError(translate('auth.loginTokens.errors.unauthorized', 'Unauthorized'), 401)

  const { error: rateLimitError } = await checkAuthRateLimit({ req, ipConfig: issueRateLimitConfig })
  if (rateLimitError) return rateLimitError

  const parsed = loginTokenIssueSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return NextResponse.json(
      { error: translate('auth.loginTokens.errors.invalidRequest', 'Invalid login token request'), fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 422, headers: noStoreHeaders },
    )
  }
  const input = parsed.data

  let redirectPath: string | null = null
  if (input.redirect) {
    redirectPath = sanitizeRedirectPath(input.redirect, REDIRECT_VALIDATION_BASE, '') || null
    if (!redirectPath || !input.redirect.startsWith('/')) {
      return jsonError(translate('auth.loginTokens.errors.invalidRedirect', 'Redirect must be a same-origin relative path'), 422)
    }
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const rbac = container.resolve('rbacService') as RbacService
  const callerIsSuperAdmin = await resolveCallerIsSuperAdmin(auth, rbac)

  // Interactive (cookie/bearer) sessions of regular users are refused even when a
  // wildcard grant such as `auth.*` covers the feature: issuing sign-in links is a
  // server-to-server capability reserved for API keys and super administrators.
  if (!auth.isApiKey && !callerIsSuperAdmin) {
    return jsonError(translate('auth.loginTokens.errors.callerNotAllowed', 'Login tokens can only be issued with an API key'), 403)
  }

  // Non-super-admin API keys cannot rely on wildcard grants (`*`, `auth.*`):
  // minting sign-in links must be granted explicitly by name in the target scope.
  // Tenant-wide super-admin API keys (`callerIsSuperAdmin`) are allowed.
  if (
    auth.isApiKey
    && !callerIsSuperAdmin
    && !(await apiKeyHasExplicitIssueGrant(auth, rbac, { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }))
  ) {
    return jsonError(translate('auth.loginTokens.errors.explicitGrantRequired', 'This API key needs an explicit auth.login_tokens.issue grant'), 403)
  }

  const notFound = () => jsonError(translate('auth.users.errors.notFound', 'User not found'), 404)
  if (!callerIsSuperAdmin && !auth.tenantId) return notFound()
  const userWhere = callerIsSuperAdmin
    ? { id: input.userId, deletedAt: null }
    : { id: input.userId, tenantId: auth.tenantId!, deletedAt: null }
  const userDecryptionScope = callerIsSuperAdmin
    ? { tenantId: null, organizationId: null }
    : { tenantId: auth.tenantId!, organizationId: null }
  const user = await findOneWithDecryption(em, User, userWhere, {}, userDecryptionScope)
  if (!user || !user.tenantId) return notFound()
  const targetTenantId = String(user.tenantId)
  const targetOrganizationId = user.organizationId ? String(user.organizationId) : null
  if (input.tenantId && input.tenantId !== targetTenantId) return notFound()
  if (!callerIsSuperAdmin && (!auth.tenantId || auth.tenantId !== targetTenantId)) return notFound()

  if (
    auth.isApiKey
    && !callerIsSuperAdmin
    && !(await apiKeyHasExplicitIssueGrant(auth, rbac, {
      tenantId: targetTenantId,
      organizationId: targetOrganizationId,
      ...(targetOrganizationId === null ? { tenantWide: true } : {}),
    }))
  ) {
    return jsonError(translate('auth.loginTokens.errors.explicitGrantRequired', 'This API key needs an explicit auth.login_tokens.issue grant'), 403)
  }

  if (!callerIsSuperAdmin) {
    try {
      await assertActorCanAccessUserTarget({
        em,
        rbacService: rbac,
        actorUserId: auth.sub,
        tenantId: auth.tenantId ?? null,
        organizationId: auth.orgId ?? null,
        targetUserId: String(user.id),
        actorIsSuperAdmin: false,
        organizationScope: await resolveOrganizationScopeForRequest({ container, auth, request: req, tenantId: auth.tenantId ?? null }),
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status, headers: noStoreHeaders })
      throw err
    }
  }

  if (
    user.isConfirmed === false
    || (user.kind && user.kind !== 'human')
    || !(await isStaffTenantActive(em, targetTenantId))
  ) {
    return notFound()
  }

  if (await isUserEffectivelySuperAdmin(em, String(user.id))) {
    return jsonError(translate('auth.loginTokens.errors.superAdminTarget', 'Login tokens cannot be issued for super administrators'), 403)
  }

  if (!callerIsSuperAdmin && !(await canIssueLoginTokenForUser({ em, rbacService: rbac, actorUserId: auth.sub, targetUser: user }))) {
    return jsonError(translate('auth.loginTokens.errors.targetNotAllowed', 'Login tokens cannot be issued for this user'), 403)
  }

  const callerFeatures = callerIsSuperAdmin
    ? ['*']
    : auth.sub
      ? (typeof rbac.getGrantedFeatures === 'function'
        ? await rbac.getGrantedFeatures(auth.sub, {
            tenantId: auth.tenantId ?? null,
            organizationId: auth.orgId ?? null,
          })
        : (await rbac.loadAcl(auth.sub, {
            tenantId: auth.tenantId ?? null,
            organizationId: auth.orgId ?? null,
          }))?.features ?? [])
      : []

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: targetTenantId,
      organizationId: targetOrganizationId,
      userId: auth.sub ?? '',
      userFeatures: callerFeatures,
    },
    input: {
      resourceKind: 'auth.login_token',
      resourceId: String(user.id),
      operation: 'create',
      mutationPayload: { userId: String(user.id), embedded: input.embedded === true },
    },
    legacyOperation: 'create',
  })
  if (!guardResult.ok) return guardResult.response

  const now = new Date()
  const ttlSeconds = resolveLoginTokenTtlSeconds(input.ttlSeconds)
  const issuedBy = auth.isApiKey ? `api_key:${String(auth.keyId ?? auth.sub)}` : `user:${auth.sub}`
  const { token, record } = await issueLoginToken(em, {
    user,
    ttlSeconds,
    sessionExpiresAt: resolveLoginTokenSessionExpiresAt(input.sessionTtlSeconds, now),
    embedded: input.embedded === true,
    redirectPath,
    issuedBy,
    now,
  })
  await guardResult.runAfterSuccess(String(record.id))

  logger.info('Login token issued', {
    loginTokenId: String(record.id),
    userId: String(user.id),
    tenantId: targetTenantId,
    issuedBy,
    ttlSeconds,
  })
  const eventScope = { tenantId: targetTenantId, organizationId: targetOrganizationId }
  void emitAuthEvent('auth.login_token.issued', {
    id: String(record.id),
    userId: String(user.id),
    issuedBy,
    ...eventScope,
  }, eventScope).catch((error) => {
    logger.warn('Failed to emit auth.login_token.issued event', { err: error, loginTokenId: String(record.id) })
    reportTelemetryError(error, { module: 'auth', code: 'auth.login_token_issued_event_failed' })
  })

  return NextResponse.json({
    ok: true,
    token,
    expiresAt: record.expiresAt.toISOString(),
    sessionExpiresAt: record.sessionExpiresAt ? record.sessionExpiresAt.toISOString() : null,
    exchangePath: withBasePath(buildLoginTokenExchangePath(token)),
  }, { status: 201, headers: noStoreHeaders })
}

const issueResponseSchema = z.object({
  ok: z.literal(true),
  token: z.string().describe('Single-use raw login token (64 hex chars). Never persisted; only its HMAC is stored.'),
  expiresAt: z.string().describe('ISO timestamp after which the token can no longer be exchanged'),
  sessionExpiresAt: z.string().nullable().describe('Hard upper bound of the session the exchange creates, when requested'),
  exchangePath: z.string().describe('Relative URL (including the configured base path) that exchanges the token for a staff session'),
})

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Issue a one-time staff login token',
  methods: {
    POST: {
      summary: 'Issue a single-use login token for a staff user',
      description:
        'Server-to-server endpoint. Requires `OM_LOGIN_TOKENS_ENABLED=true`, the `auth.login_tokens.issue` feature (non-super-admin API keys need it granted by name; wildcards such as `auth.*` do not count), and an API key or super-administrator caller. Non-super-admin callers may only target users of their own tenant and organization scope whose roles and permissions they could grant themselves, the same rule as for editing a user. Super-administrator targets are refused. The rule is checked again when the token is exchanged. The token expires after `ttlSeconds` (default 60, capped by `OM_LOGIN_TOKEN_MAX_TTL_SECONDS`) and can be exchanged exactly once.',
      requestBody: { contentType: 'application/json', schema: loginTokenIssueSchema },
      responses: [{ status: 201, description: 'Token issued', schema: issueResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthenticated', schema: errorSchema },
        { status: 403, description: 'Caller not allowed, super-administrator target, or target user with rights the caller does not hold', schema: errorSchema },
        { status: 404, description: 'Feature disabled or user not found in caller scope', schema: errorSchema },
        { status: 422, description: 'Validation failed', schema: errorSchema },
        { status: 429, description: 'Rate limited', schema: rateLimitErrorSchema },
      ],
    },
  },
}
