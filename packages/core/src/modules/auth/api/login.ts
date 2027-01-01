import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { userLoginSchema } from '@open-mercato/core/modules/auth/data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import {
  buildClearSessionCookieOptions,
  buildSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EventBus } from '@open-mercato/events/types'
import { parseBooleanToken, parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { resolveLoginClientMeta } from '@open-mercato/core/modules/auth/lib/loginClientMeta'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { setRateLimitRequestTelemetryContext } from '@open-mercato/shared/lib/ratelimit/telemetryContext'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  checkAuthRateLimit,
  resetAuthRateLimit,
} from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import {
  AUTH_RATE_LIMIT_CLIENT_COOKIE,
  AUTH_RATE_LIMIT_CLIENT_COOKIE_MAX_AGE_SECONDS,
  createAuthRateLimitClientToken,
  resolveVerifiedRateLimitClient,
} from '@open-mercato/core/modules/auth/lib/rateLimitClientCookie'
import {
  AccountAttemptLimitUnavailableError,
  resolveAccountAttemptKey,
  verifyWithinAccountAttemptLimit,
} from '@open-mercato/core/modules/auth/lib/accountAttemptLimit'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import {
  AUTH_DEVICE_COOKIE,
  buildAuthDeviceCookieOptions,
  expireLegacyAuthDeviceCookie,
  resolveOrCreateLoginDevice,
  resolveVerifiedDeviceId,
} from '@open-mercato/core/modules/auth/lib/deviceCookie'
import { runCustomRouteAfterInterceptors } from '@open-mercato/shared/lib/crud/custom-route-interceptor'
import { sanitizeRedirectPath } from '@open-mercato/core/modules/auth/lib/safeRedirect'
import { getAppBaseUrl, isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { handleAuthRouteError } from '@open-mercato/core/modules/auth/api/routeError'
import { capturePasswordSessionProof, isAuthSessionRejectedError, type PasswordSessionProof } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { findActiveStaffTenantIds, isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import {
  isInteractiveStaffUser,
  resolveUnhintedStaffLoginCandidate,
  type StaffLoginFailureReason,
} from '@open-mercato/core/modules/auth/lib/multiTenantEmail'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { User } from '@open-mercato/core/modules/auth/data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  getTelemetryRuntime,
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { readBoundedRequestBytes, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks/body'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { withBasePath } from '@open-mercato/shared/lib/url/basePath'

const logger = createLogger('auth.api')

function reportLoginFailure(
  error: unknown,
  code: 'auth.login_interceptor_failed' | 'auth.login_revoke_failed' | 'auth.login_event_enqueue_failed',
  message: string,
  attributes?: Record<string, string | number | boolean>,
): void {
  try {
    logger.error(message, { err: error, code, ...(attributes ?? {}) })
  } catch {
    // Never let logging prevent the fail-closed response.
  }
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'auth',
      code,
      ...(attributes ? { attributes } : {}),
    })
  } catch (telemetryError) {
    try {
      logger.warn('Failed to report auth login error to telemetry', { err: telemetryError, code })
    } catch {
      // Never let telemetry prevent the fail-closed response.
    }
  }
}

async function revokeProvisionalSession(auth: AuthService, sessionId: string): Promise<void> {
  try {
    await auth.deleteSessionById(sessionId)
  } catch (error) {
    reportLoginFailure(error, 'auth.login_revoke_failed', 'Failed to revoke provisional login session')
  }
}

const loginRateLimitConfig = readEndpointRateLimitConfig('LOGIN', {
  points: 5, duration: 60, blockDuration: 60, keyPrefix: 'login',
})
const loginIpRateLimitConfig = readEndpointRateLimitConfig('LOGIN_IP', {
  points: 20, duration: 60, blockDuration: 60, keyPrefix: 'login-ip',
})
const loginAccountRateLimitConfig = readEndpointRateLimitConfig('LOGIN_ACCOUNT', {
  points: 15, duration: 300, keyPrefix: 'login-account',
})
const LOGIN_BODY_MAX_BYTES = 16 * 1024
const TIMING_EQUALIZATION_TENANT_ID = '00000000-0000-0000-0000-000000000000'

export const metadata = { requireAuth: false }

// validation comes from userLoginSchema

type ParsedLoginForm = {
  email: string
  password: string
  remember: boolean
  tenantIdRaw: string
  requiredRoles: string[]
  redirectTo: string
}

function parseRequiredRoles(rawValue: string): string[] {
  return rawValue
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
}

async function parseLoginForm(req: Request): Promise<ParsedLoginForm> {
  const rawContentType = req.headers.get('content-type') ?? ''
  const contentType = rawContentType.split(';')[0].trim().toLowerCase()

  try {
    const body = Buffer.from(await readBoundedRequestBytes(req, { maxBytes: LOGIN_BODY_MAX_BYTES }))
    if (contentType === 'application/x-www-form-urlencoded') {
      const params = new URLSearchParams(body.toString('utf8'))
      const requireRoleRaw = String(params.get('requireRole') ?? params.get('role') ?? '').trim()
      return {
        email: String(params.get('email') ?? ''),
        password: String(params.get('password') ?? ''),
        remember: parseBooleanToken(params.get('remember')) === true,
        tenantIdRaw: String(params.get('tenantId') ?? params.get('tenant') ?? '').trim(),
        requiredRoles: requireRoleRaw ? parseRequiredRoles(requireRoleRaw) : [],
        redirectTo: String(params.get('redirect') ?? ''),
      }
    }

    const form = await new Response(body, { headers: { 'content-type': rawContentType } }).formData()
    const requireRoleRaw = String(form.get('requireRole') ?? form.get('role') ?? '').trim()
    return {
      email: String(form.get('email') ?? ''),
      password: String(form.get('password') ?? ''),
      remember: parseBooleanToken(form.get('remember')?.toString()) === true,
      tenantIdRaw: String(form.get('tenantId') ?? form.get('tenant') ?? '').trim(),
      requiredRoles: requireRoleRaw ? parseRequiredRoles(requireRoleRaw) : [],
      redirectTo: String(form.get('redirect') ?? ''),
    }
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw error
    return {
      email: '',
      password: '',
      remember: false,
      tenantIdRaw: '',
      requiredRoles: [],
      redirectTo: '',
    }
  }
}

// Resolving translations can itself be what failed, so the generic message is
// recovered defensively — the error path must never throw a second time.
async function resolveGenericLoginError(): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate('auth.login.errors.generic', 'An error occurred. Please try again.')
  } catch {
    return 'An error occurred. Please try again.'
  }
}

export async function POST(req: Request) {
  const { response } = await runInOwnedRequestScope(async () => {
    if (
      (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
      || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
    ) {
      setRateLimitRequestTelemetryContext({
        method: 'POST',
        route: '/auth/login',
        moduleId: 'auth',
        skipApm: false,
        rateLimitObserved: false,
        rateLimitUnavailableObserved: false,
      })
    }
    try {
      return { response: await handleLoginRequest(req) }
    } catch (error) {
      if (error instanceof WebhookBodyTooLargeError) {
        return { response: NextResponse.json({ ok: false, error: await resolveGenericLoginError() }, { status: 413 }) }
      }
      if (error instanceof AccountAttemptLimitUnavailableError) return { response: error.response }
      return {
        response: handleAuthRouteError(error, {
          scope: 'auth.login',
          message: await resolveGenericLoginError(),
        }),
      }
    }
  })
  return response
}

async function handleLoginRequest(req: Request) {
  const { translate } = await resolveTranslations()
  if (isCrossSiteBrowserRequest(req)) {
    return NextResponse.json({ ok: false, error: translate('auth.login.errors.crossSiteRequest', 'This sign-in request did not come from this application. Open the sign-in page and try again.') }, { status: 403 })
  }
  const requireShared = parseBooleanWithDefault(process.env.RATE_LIMIT_LOGIN_REQUIRE_SHARED, false)
  const { error: ipRateLimitError } = await checkAuthRateLimit({
    req, requireShared, ipConfig: loginIpRateLimitConfig, ipCheck: 'trusted-only',
  })
  if (ipRateLimitError) return ipRateLimitError
  const { email, password, remember, tenantIdRaw, requiredRoles, redirectTo } = await parseLoginForm(req)
  // Rate limit — enforce the client layers pre-auth before validation and DB work.
  // Without a trusted client IP (e.g., RATE_LIMIT_TRUST_PROXY_DEPTH=0), returning browsers
  // presenting a valid HMAC-signed `om_rl_client` cookie bound to this email get an isolated
  // bucket while anonymous callers stay strictly pre-auth limited on `global:<emailHash>` (#10695).
  const compoundConfig = requireShared ? { ...loginRateLimitConfig, requireShared } : loginRateLimitConfig
  const accountConfig = requireShared ? { ...loginAccountRateLimitConfig, requireShared } : loginAccountRateLimitConfig
  const { error: rateLimitError, compoundKey: rateLimitCompoundKey } = await checkAuthRateLimit({
    req, requireShared, ipConfig: loginIpRateLimitConfig, compoundConfig, compoundIdentifier: email,
    isolateByIdentifierWithoutTrustedIp: true, ipCheck: 'untrusted-only',
    useSignedClientCookieWithoutTrustedIp: true,
  })
  if (rateLimitError) return rateLimitError
  const parsed = userLoginSchema.pick({ email: true, password: true, tenantId: true }).safeParse({
    email,
    password,
    tenantId: tenantIdRaw || undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: translate('auth.login.errors.invalidCredentials', 'Invalid credentials') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const auth = (container.resolve('authService') as AuthService)
  const tenantId = parsed.data.tenantId ?? null
  let user: User | null = null
  let proof: PasswordSessionProof | null = null
  let failureAuditUser: User | null = null
  let failureReason: StaffLoginFailureReason = 'invalid_credentials'
  let accountLimited = false
  const emailHash = computeEmailHash(parsed.data.email)
  const returningClient = resolveVerifiedRateLimitClient(req, emailHash)

  // Across distinct IPs / IPv6 prefixes, `LOGIN_ACCOUNT` slows distributed guessing without
  // permanently locking out accounts (#13907). It counts per user ID, because one address can
  // belong to accounts in several tenants (#14643).
  const verifyPassword = (candidate: User | null, candidatePassword: string) => verifyWithinAccountAttemptLimit({
    req,
    emailHash,
    returningClient,
    accountId: candidate ? String(candidate.id) : null,
    accountConfig,
    requireShared,
    verify: () => auth.verifyPassword(candidate, candidatePassword),
    onLimited: () => { accountLimited = true },
  })

  const em = container.resolve<EntityManager>('em')
  if (tenantId) {
    const hintedUser = await auth.findUserByEmailAndTenant(parsed.data.email, tenantId)
    // Always verify the password and check tenant eligibility — verifyPassword
    // runs a password-hash verification even when the user is missing or has no
    // hash, and isStaffTenantActive always executes a tenant lookup (falling
    // back to the request tenantId or a nil-UUID sentinel) — so unknown-email,
    // wrong-password, deactivated, and inactive-tenant cases execute the same
    // DB queries and return an identical 401 with uniform latency (#13969).
    const hintedProof = hintedUser ? capturePasswordSessionProof(hintedUser) : null
    const ok = await verifyPassword(hintedUser, parsed.data.password)
    const tenantLookupId = hintedUser?.tenantId?.trim() || tenantId || TIMING_EQUALIZATION_TENANT_ID
    const tenantLookupActive = await isStaffTenantActive(em, tenantLookupId)
    const tenantActive = hintedUser ? (hintedUser.tenantId == null ? true : tenantLookupActive) : false
    if (
      hintedUser
      && hintedProof
      && ok
      && isInteractiveStaffUser(hintedUser)
      && hintedUser.isConfirmed !== false
      && tenantActive
    ) {
      user = hintedUser
      proof = hintedProof
    } else {
      failureAuditUser = hintedUser
      if (hintedUser && isInteractiveStaffUser(hintedUser) && hintedUser.isConfirmed === false) failureReason = 'account_deactivated'
      else if (hintedUser && !tenantActive) failureReason = 'tenant_unavailable'
      else if (hintedUser && isInteractiveStaffUser(hintedUser) && hintedUser.passwordHash) failureReason = 'invalid_password'
      else failureReason = 'invalid_credentials'
    }
  } else {
    const users = await auth.findUsersByEmail(parsed.data.email)
    // Unhinted sign-in verifies the password across a fixed bounded number of
    // active local-password candidates (padded with dummy verifications) and
    // equalizes the tenant eligibility lookup when no candidate triggered one,
    // so a colliding row in another tenant cannot block sign-in while DB work,
    // response time, and 401 bodies stay uniform across zero, one, and multiple
    // accounts (issues #2242, #13969, #14643).
    const resolution = await resolveUnhintedStaffLoginCandidate({
      users,
      password: parsed.data.password,
      verifyPassword,
      isTenantActive: (candidateTenantId) => isStaffTenantActive(em, candidateTenantId),
      resolveActiveTenantIds: (candidateTenantIds) => findActiveStaffTenantIds(em, candidateTenantIds),
      equalizeTenantLookupId: TIMING_EQUALIZATION_TENANT_ID,
    })
    if (resolution.ok) {
      user = resolution.user
      proof = resolution.proof
    } else {
      failureAuditUser = resolution.auditUser
      failureReason = resolution.reason
    }
  }

  const auditUser = user ?? failureAuditUser
  const signInEventsEnabled = parseBooleanToken(process.env.OM_AUTH_SIGN_IN_DURABLE_EVENTS) === true
  const loginEventScope = {
    tenantId: auditUser?.tenantId ? String(auditUser.tenantId) : null,
    organizationId: auditUser?.organizationId ? String(auditUser.organizationId) : null,
  }
  const loginEventOptions = {
    ...loginEventScope,
    persistent: true,
    skipPersistentSubscribersInline: true,
  }
  async function emitLoginEvent(
    event: 'auth.login.success' | 'auth.login.failed',
    payload: { email: string; id?: string; userId?: string | null; reason?: string; deviceId?: string | null; mfaPending?: boolean },
    attemptId: string,
  ): Promise<void> {
    try {
      await emitAuthEvent(event, {
        ...payload,
        ...loginEventScope,
        ...resolveLoginClientMeta(req, container),
        attemptId,
      }, loginEventOptions)
    } catch {
      const message = 'Failed to enqueue login event'
      reportLoginFailure(new Error(message), 'auth.login_event_enqueue_failed', message)
    }
  }
  const loginEmail = parsed.data.email
  const loginUserId = auditUser ? String(auditUser.id) : null
  function emitLoginFailure(reason: string): void {
    if (signInEventsEnabled) {
      void emitLoginEvent('auth.login.failed', { email: loginEmail, userId: loginUserId, reason }, randomUUID())
    } else if (reason !== 'role_denied') {
      void emitAuthEvent('auth.login.failed', { email: loginEmail, reason }).catch(() => undefined)
    }
  }
  if (!user || !proof) {
    // The 401 body stays identical for every branch so the response never reveals
    // which one fired. `reason` goes to the audit stream instead, where separating a
    // deactivated account from a mistyped password is the whole point — otherwise
    // repeated attempts against a disabled account look like ordinary fat-fingering.
    logger.warn('Staff sign-in failed', { reason: failureReason, accountLimited })
    emitLoginFailure(failureReason)
    return NextResponse.json({ ok: false, error: translate('auth.login.errors.invalidCredentials', 'Invalid email or password') }, { status: 401 })
  }
  // Optional role requirement
  if (requiredRoles.length) {
    const userRoleNames = await auth.getUserRoles(user, tenantId ?? (user.tenantId ? String(user.tenantId) : null))
    const authorized = requiredRoles.some(r => userRoleNames.includes(r))
    if (!authorized) {
      emitLoginFailure('role_denied')
      return NextResponse.json({ ok: false, error: translate('auth.login.errors.permissionDenied', 'Not authorized for this area') }, { status: 403 })
    }
  }
  const resolvedTenantId = tenantId ?? (user.tenantId ? String(user.tenantId) : null)
  const userRoleNames = await auth.getUserRoles(user, resolvedTenantId)
  try {
    const eventBus = (container.resolve('eventBus') as EventBus)
    void eventBus.emitEvent('query_index.coverage.warmup', {
      tenantId: resolvedTenantId,
    }).catch(() => undefined)
  } catch {
    // optional warmup
  }
  const rememberMeDays = Number(process.env.REMEMBER_ME_DAYS || '30')
  const accessTokenMaxAgeSeconds = 60 * 60 * 8
  const sessionExpiresAt = remember
    ? new Date(Date.now() + rememberMeDays * 24 * 60 * 60 * 1000)
    : new Date(Date.now() + accessTokenMaxAgeSeconds * 1000)
  let createdSession: Awaited<ReturnType<AuthService['createSession']>>
  try {
    createdSession = await auth.createSession(user, sessionExpiresAt, proof)
  } catch (error) {
    if (!isAuthSessionRejectedError(error)) throw error
    logger.warn('Staff sign-in failed', { reason: 'account_deactivated' })
    emitLoginFailure('account_deactivated')
    return NextResponse.json({ ok: false, error: translate('auth.login.errors.invalidCredentials', 'Invalid email or password') }, { status: 401 })
  }
  const { session: loginSession, token: sessionRefreshToken } = createdSession
  try {
    await auth.updateLastLoginAt(user)
    if (typeof auth.rehashPasswordIfNeeded === 'function') {
      await auth.rehashPasswordIfNeeded(user, parsed.data.password)
    }
    if (rateLimitCompoundKey) {
      await resetAuthRateLimit(rateLimitCompoundKey, compoundConfig)
    }
    const accountId = String(user.id)
    for (const attemptKey of new Set([accountId, resolveAccountAttemptKey(accountId, returningClient)])) {
      await resetAuthRateLimit(attemptKey, accountConfig)
    }
  } catch (error) {
    await revokeProvisionalSession(auth, String(loginSession.id))
    throw error
  }
  const loginScope = {
    tenantId: resolvedTenantId,
    organizationId: user.organizationId ? String(user.organizationId) : null,
  }
  const sessionEmail = looksLikeEncryptedPayload(user.email) ? parsed.data.email : user.email
  const token = signJwt({
    sub: String(user.id),
    sid: String(loginSession.id),
    tenantId: resolvedTenantId,
    orgId: loginScope.organizationId,
    email: sessionEmail,
    roles: userRoleNames
  })
  const responseData: { ok: true; token: string; redirect: string; refreshToken?: string } = {
    ok: true,
    token,
    redirect: sanitizeRedirectPath(redirectTo, getAppBaseUrl(req), '/backend'),
  }
  if (remember) {
    responseData.refreshToken = sessionRefreshToken
  }
  const interceptedResponse = await runCustomRouteAfterInterceptors({
    routePath: 'auth/login',
    method: 'POST',
    request: {
      method: 'POST',
      url: req.url,
      body: {
        email: parsed.data.email,
        tenantId: parsed.data.tenantId ?? undefined,
        remember,
        requireRole: requiredRoles.length > 0 ? requiredRoles : undefined,
      },
      headers: Object.fromEntries(req.headers.entries()),
    },
    response: {
      statusCode: 200,
      body: responseData,
      headers: {},
    },
    context: {
      em,
      container,
    },
  })
  if (!interceptedResponse.ok) {
    const interceptorError = new Error(`Login after-interceptor failed with status ${interceptedResponse.statusCode}`)
    reportLoginFailure(
      interceptorError,
      'auth.login_interceptor_failed',
      'Login after-interceptor failed; revoking provisional session and denying login',
      { statusCode: interceptedResponse.statusCode },
    )
    await revokeProvisionalSession(auth, String(loginSession.id))
    emitLoginFailure('after_interceptor_failed')
    return NextResponse.json(
      { ok: false, error: translate('auth.login.errors.generic', 'An error occurred. Please try again.') },
      { status: interceptedResponse.statusCode, headers: interceptedResponse.headers },
    )
  }
  const interceptedBody = interceptedResponse.body
  const authTokenForCookie = typeof interceptedBody.token === 'string' && interceptedBody.token.length > 0
    ? interceptedBody.token
    : token
  const refreshTokenForCookie = typeof interceptedBody.refreshToken === 'string'
    ? interceptedBody.refreshToken
    : undefined

  // An interceptor that swaps the issued token (the MFA challenge hands back a provisional
  // `mfa_pending` token) has not completed authentication. Any `session_token` still in the
  // browser from an earlier login would let `GET /api/auth/session/refresh` mint a full staff
  // token and skip the outstanding second factor, so it is cleared alongside the swap.
  // Device identity issuance and adoption are likewise deferred until authentication completes.
  const authTokenReplacedByInterceptor = authTokenForCookie !== token
  const loginDevice = authTokenReplacedByInterceptor ? null : resolveOrCreateLoginDevice(req)
  const existingVerifiedDeviceId = authTokenReplacedByInterceptor ? resolveVerifiedDeviceId(req) : null
  const eventDeviceId = loginDevice ? loginDevice.deviceId : existingVerifiedDeviceId
  const successPayload = { id: String(user.id), email: sessionEmail }
  if (signInEventsEnabled) {
    void emitLoginEvent(
      'auth.login.success',
      {
        ...successPayload,
        ...(eventDeviceId ? { deviceId: eventDeviceId } : {}),
        ...(authTokenReplacedByInterceptor ? { mfaPending: true } : {}),
      },
      String(loginSession.id),
    )
  } else {
    void emitAuthEvent('auth.login.success', { ...successPayload, ...loginScope }, loginScope).catch(() => undefined)
  }

  const res = NextResponse.json(interceptedBody, { status: interceptedResponse.statusCode, headers: interceptedResponse.headers })
  res.cookies.set(
    getStaffAuthCookieName(),
    authTokenForCookie,
    buildSessionCookieOptions({ maxAge: accessTokenMaxAgeSeconds }),
  )
  const rateLimitClientToken = createAuthRateLimitClientToken(parsed.data.email, String(user.id), returningClient)
  if (rateLimitClientToken) {
    res.cookies.set(AUTH_RATE_LIMIT_CLIENT_COOKIE, rateLimitClientToken, {
      httpOnly: true,
      path: withBasePath('/api/auth'),
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: AUTH_RATE_LIMIT_CLIENT_COOKIE_MAX_AGE_SECONDS,
    })
  }
  if (loginDevice) {
    res.cookies.set(AUTH_DEVICE_COOKIE, loginDevice.cookieValue, buildAuthDeviceCookieOptions())
  }
  // A successful login changes the browser's identity. The scope-selection cookies
  // (`om_selected_org`, `om_selected_tenant`) outlive sessions by design (30-day
  // client-side max-age) and `applySuperAdminScope` honors them for super-admins
  // without checking who made the selection, so a selection left by a previous user
  // would silently re-scope this one under the previous user's tenant/organization.
  // Expire both next to the identity cookies, mirroring logout (#7465). Refresh and
  // profile re-issue tokens for the SAME user and deliberately keep the selection.
  res.cookies.set(SELECTED_ORGANIZATION_COOKIE, '', { path: '/', maxAge: 0 })
  res.cookies.set(SELECTED_TENANT_COOKIE, '', { path: '/', maxAge: 0 })
  if (remember && refreshTokenForCookie) {
    const expiresAt = new Date(Date.now() + rememberMeDays * 24 * 60 * 60 * 1000)
    res.cookies.set(
      getStaffSessionCookieName(),
      refreshTokenForCookie,
      buildSessionCookieOptions({ expires: expiresAt }),
    )
  } else if (!remember && !authTokenReplacedByInterceptor) {
    res.cookies.set(
      getStaffSessionCookieName(),
      sessionRefreshToken,
      buildSessionCookieOptions({ maxAge: accessTokenMaxAgeSeconds }),
    )
  } else if (authTokenReplacedByInterceptor) {
    res.cookies.set(getStaffSessionCookieName(), '', buildClearSessionCookieOptions())
  }
  if (loginDevice && !loginDevice.isNew) expireLegacyAuthDeviceCookie(res)
  return res
}

const loginRequestSchema = userLoginSchema.extend({
  password: z.string().min(6).describe('User password'),
  remember: z.enum(['on', '1', 'true']).optional().describe('Persist the session (submit `on`, `1`, or `true`).'),
}).describe('Login form payload')

const loginSuccessSchema = z.object({
  ok: z.literal(true),
  token: z.string().describe('JWT token issued for subsequent API calls'),
  redirect: z.string().nullable().describe('Next location the client should navigate to'),
  refreshToken: z.string().optional().describe('Long-lived refresh token for obtaining new access tokens (only present when remember=true)'),
})

const loginErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})

const loginMethodDoc: OpenApiMethodDoc = {
  summary: 'Authenticate user credentials',
  description: 'Validates the submitted credentials and issues a bearer token cookie for subsequent API calls. A successful login also clears the organization-scope selection cookies (`om_selected_org`, `om_selected_tenant`) so a selection left by a previous user in the same browser cannot re-scope the new session; failed logins leave them untouched.',
  tags: ['Authentication & Accounts'],
  requestBody: {
    contentType: 'application/x-www-form-urlencoded',
    schema: loginRequestSchema,
    description: 'Form-encoded payload captured from the login form.',
  },
  responses: [
    {
      status: 200,
      description: 'Authentication succeeded',
      schema: loginSuccessSchema,
    },
  ],
  errors: [
    { status: 400, description: 'Validation failed', schema: loginErrorSchema },
    { status: 401, description: 'Invalid credentials', schema: loginErrorSchema },
    { status: 403, description: 'User lacks required role, or the request was submitted cross-site', schema: loginErrorSchema },
    { status: 413, description: 'Login payload is too large', schema: loginErrorSchema },
    { status: 429, description: 'Too many login attempts', schema: rateLimitErrorSchema },
    {
      status: 503,
      description: 'Required shared login rate limiter unavailable, or password hashing capacity exhausted (see Retry-After)',
      schema: z.union([loginErrorSchema, rateLimitErrorSchema]),
    },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Authenticate user credentials',
  description: 'Accepts login form submissions and manages cookie/session issuance.',
  methods: {
    POST: loginMethodDoc,
  },
}
