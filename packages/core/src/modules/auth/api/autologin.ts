import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { buildSessionCookieOptions, getStaffAuthCookieName } from '@open-mercato/shared/lib/auth/cookies'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { buildSafeRedirectResponse, resolveTrustedRedirectBase } from '@open-mercato/core/modules/auth/lib/requestRedirect'
import { sanitizeRedirectPath } from '@open-mercato/core/modules/auth/lib/safeRedirect'
import { resolveAutoLoginCredentials } from '@open-mercato/core/modules/auth/lib/autologin'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { capturePasswordSessionProof, isAuthSessionRejectedError } from '@open-mercato/core/modules/auth/lib/sessionEligibility'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'

export const metadata = { requireAuth: false }

const accessTokenMaxAgeSeconds = 60 * 60 * 8
const TIMING_EQUALIZATION_TENANT_ID = '00000000-0000-0000-0000-000000000000'
const logger = createLogger('auth').child({ component: 'autologin' })

type LoginMfaAdmissionPort = {
  admit: (
    identity: {
      subject: string
      tenantId: string | null
      organizationId: string | null
      email: string | null | undefined
      roles: string[]
    },
    options?: { source?: string },
  ) => Promise<{ status: string }>
}

async function requiresMfaChallenge(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  identity: Parameters<LoginMfaAdmissionPort['admit']>[0],
): Promise<boolean> {
  const mfaAdmission = tryResolve<LoginMfaAdmissionPort>(container, 'loginMfaAdmissionService')
  if (!mfaAdmission) return false
  try {
    const admission = await mfaAdmission.admit(identity, { source: 'auth/autologin' })
    return admission.status === 'challenge'
  } catch (error) {
    logger.warn('MFA admission failed during autologin; falling back to login', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'auth', code: 'auth.autologin_mfa_admission_failed' })
    return true
  }
}

// Demo-only convenience: when OM_AUTOLOGIN_* credentials are configured, sign the
// visitor in with those credentials and redirect into the app. Gated entirely
// behind env vars — the homepage only routes here when they are set. On any
// failure (feature off, bad credentials) it falls back to the manual login form
// so a misconfigured demo can never loop.
export async function GET(req: Request) {
  const url = new URL(req.url)
  const baseUrl = resolveTrustedRedirectBase(req) ?? url.origin
  const redirectTo = sanitizeRedirectPath(url.searchParams.get('redirect'), baseUrl, '/backend')

  const credentials = resolveAutoLoginCredentials()
  if (!credentials) {
    return buildSafeRedirectResponse(req, '/login')
  }

  // Already signed in — go straight to the app instead of re-issuing a session.
  const existing = await getAuthFromRequest(req)
  if (existing) {
    return buildSafeRedirectResponse(req, redirectTo)
  }

  const container = await createRequestContainer()
  const auth = container.resolve<AuthService>('authService')

  let user = null
  if (credentials.tenantId) {
    user = await auth.findUserByEmailAndTenant(credentials.email, credentials.tenantId)
  } else {
    const users = await auth.findUsersByEmail(credentials.email)
    user = users.length === 1 ? users[0] : null
  }

  const proof = user ? capturePasswordSessionProof(user) : null
  const ok = await auth.verifyPassword(user, credentials.password)
  const tenantLookupId = user?.tenantId ?? credentials.tenantId ?? TIMING_EQUALIZATION_TENANT_ID
  const tenantLookupActive = await isStaffTenantActive(container.resolve('em'), tenantLookupId)
  const tenantActive = user ? (user.tenantId == null ? true : tenantLookupActive) : false
  if (!user || !proof || !ok || !tenantActive) {
    // Misconfigured demo credentials — never loop; drop to the manual form.
    logger.warn('OM_AUTOLOGIN credentials did not resolve to a single valid user; falling back to login')
    return buildSafeRedirectResponse(req, '/login')
  }

  const resolvedTenantId = credentials.tenantId ?? (user.tenantId ? String(user.tenantId) : null)
  const roles = await auth.getUserRoles(user, resolvedTenantId)
  const mfaChallengeRequired = await requiresMfaChallenge(container, {
    subject: String(user.id),
    tenantId: resolvedTenantId,
    organizationId: user.organizationId ? String(user.organizationId) : null,
    email: user.email,
    roles,
  })
  if (mfaChallengeRequired) {
    logger.warn('OM_AUTOLOGIN account requires an MFA challenge; falling back to login')
    return buildSafeRedirectResponse(req, '/login')
  }
  await auth.updateLastLoginAt(user)
  const expiresAt = new Date(Date.now() + accessTokenMaxAgeSeconds * 1000)
  const createdSession = await auth.createSession(user, expiresAt, proof).catch((error: unknown) => {
    if (!isAuthSessionRejectedError(error)) throw error
    return null
  })
  if (!createdSession) return buildSafeRedirectResponse(req, '/login')
  const { session } = createdSession
  const loginScope = {
    tenantId: resolvedTenantId,
    organizationId: user.organizationId ? String(user.organizationId) : null,
  }
  const token = signJwt({
    sub: String(user.id),
    sid: String(session.id),
    tenantId: resolvedTenantId,
    orgId: loginScope.organizationId,
    email: user.email,
    roles,
  })
  void emitAuthEvent('auth.login.success', {
    id: String(user.id),
    email: user.email,
    ...loginScope,
  }, loginScope).catch(() => undefined)

  const res = buildSafeRedirectResponse(req, redirectTo)
  res.cookies.set(
    getStaffAuthCookieName(),
    token,
    buildSessionCookieOptions({ maxAge: accessTokenMaxAgeSeconds }),
  )
  return res
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Demo autologin',
  methods: {
    GET: {
      summary: 'Auto sign-in using env-configured demo credentials',
      description:
        'When OM_AUTOLOGIN_EMAIL / OM_AUTOLOGIN_PASSWORD are configured, signs the visitor in with those credentials and redirects into the app. Intended for single-tenant demo instances only. Falls back to the login page when disabled or misconfigured.',
      responses: [
        { status: 307, description: 'Redirect into the app (or to /login on failure)', mediaType: 'text/html' },
      ],
    },
  },
}
