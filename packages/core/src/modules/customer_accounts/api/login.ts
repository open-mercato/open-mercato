import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { getPasswordHasher, isPasswordHasherBusyError } from '@open-mercato/shared/lib/auth/passwordHasher'
import { handleAuthRouteError, passwordHasherBusyResponse } from '@open-mercato/core/modules/auth/api/routeError'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { loginSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerSessionService } from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { getClientIp } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  checkAuthRateLimit,
  resetAuthRateLimit,
  customerLoginRateLimitConfig,
  customerLoginIpRateLimitConfig,
} from '@open-mercato/core/modules/customer_accounts/lib/rateLimiter'
import {
  resolveTenantContext,
  TenantResolutionError,
} from '@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import type { EntityManager } from '@mikro-orm/postgresql'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

function reportLoginEventError(error: unknown): void {
  getTelemetryRuntime()?.reportError(error, { module: 'customer_accounts', code: 'customer_accounts.login_event_failed' })
}

export async function POST(req: Request) {
  try {
    return await handlePortalLoginRequest(req)
  } catch (error) {
    if (isPasswordHasherBusyError(error)) {
      const { translate } = await resolveTranslations()
      return passwordHasherBusyResponse(translate('auth.login.errors.invalidCredentials', 'Invalid email or password'))
    }
    if (isEncryptionUnavailableError(error)) {
      const { translate } = await resolveTranslations()
      return handleAuthRouteError(error, {
        scope: 'customer_accounts.login',
        message: translate('auth.login.errors.generic', 'An error occurred. Please try again.'),
      })
    }
    throw error
  }
}

async function handlePortalLoginRequest(req: Request) {
  if (isCrossSiteBrowserRequest(req)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('customer_accounts.errors.crossSiteRequest', 'This sign-in request did not come from this application. Open the sign-in page and try again.') }, { status: 403 })
  }
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = loginSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Invalid credentials' }, { status: 400 })
  }

  const { email, password } = parsed.data
  let tenantId: string
  try {
    const context = await resolveTenantContext(req, parsed.data.tenantId, {
      organizationId: parsed.data.organizationId ?? null,
    })
    tenantId = context.tenantId
  } catch (err) {
    if (err instanceof TenantResolutionError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status })
    }
    throw err
  }

  const { error: rateLimitError, compoundKey } = await checkAuthRateLimit({
    req,
    ipConfig: customerLoginIpRateLimitConfig,
    compoundConfig: customerLoginRateLimitConfig,
    compoundIdentifier: email,
    isolateByIdentifierWithoutTrustedIp: true,
  })
  if (rateLimitError) return rateLimitError

  const container = await createRequestContainer()
  const customerUserService = container.resolve('customerUserService') as CustomerUserService

  const user = await customerUserService.findByEmail(email, tenantId)

  // Equalize response timing and error responses across every failed-login branch so an
  // attacker cannot enumerate which emails have an account in this tenant. Unknown,
  // password-less, inactive, locked, wrong-password, and unverified accounts all run a
  // password-hash verification (`equalizeTiming` on branches without a usable hash, with the
  // configured OM_PASSWORD_HASH algorithm) and return the same generic 401 — lockout/deactivation guidance is
  // conveyed out-of-band (e.g. email), never in the synchronous response.
  if (!user || !user.passwordHash || !(await isCustomerTenantActive(container.resolve('em') as EntityManager, tenantId))) {
    await getPasswordHasher().equalizeTiming(password)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'invalid_credentials', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!user.isActive) {
    await getPasswordHasher().equalizeTiming(password)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'inactive', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (customerUserService.checkLockout(user)) {
    await getPasswordHasher().equalizeTiming(password)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'locked', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  const passwordValid = await customerUserService.verifyPassword(user, password)
  if (!passwordValid) {
    await customerUserService.incrementFailedAttempts(user)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'invalid_password', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!user.emailVerifiedAt) {
    void emitCustomerAccountsEvent('customer_accounts.login.failed', {
      email,
      reason: 'email_not_verified',
      tenantId,
    }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  return runWithDatabaseExecutionContext({ kind: 'tenant', tenantId, source: 'public-token', operation: 'customer-login' }, async () => {
    const tenantContainer = await createRequestContainer()
    try {
      const customerUserService = tenantContainer.resolve('customerUserService') as CustomerUserService
      const customerSessionService = tenantContainer.resolve('customerSessionService') as CustomerSessionService
      const customerRbacService = tenantContainer.resolve('customerRbacService') as CustomerRbacService

      if (!(await customerUserService.resetFailedAttemptsUnlessLocked(user))) {
        void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'locked', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
        return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
      }
      await customerUserService.updateLastLoginAt(user)
      // Upgrade an outdated password hash (OM_PASSWORD_HASH) while the plaintext is at hand; never
      // fails the login. Guarded because apps may override `customerUserService` with a class that predates it.
      if (typeof customerUserService.rehashPasswordIfNeeded === 'function') {
        await customerUserService.rehashPasswordIfNeeded(user, password)
      }

      if (compoundKey) {
        await resetAuthRateLimit(compoundKey, customerLoginRateLimitConfig)
      }

      const loginScope = {
        tenantId,
        organizationId: user.organizationId,
      }
      const resolvedFeatures = await customerRbacService.getEffectiveFeatures(user.id, loginScope)

      const ip = getClientIp(req, 0)
      const userAgent = req.headers.get('user-agent') || null
      const { rawToken, jwt } = await customerSessionService.createSession(user, resolvedFeatures, ip, userAgent)

      const presentedEmail = isEncryptedPayloadShape(user.email) ? email : user.email
      const presentedDisplayName = isEncryptedPayloadShape(user.displayName) ? '' : user.displayName

      await emitCustomerAccountsEvent('customer_accounts.login.success', {
        id: user.id,
        email: presentedEmail,
        ...loginScope,
      }, loginScope).catch(reportLoginEventError)

      const res = NextResponse.json({
        ok: true,
        user: {
          id: user.id,
          email: presentedEmail,
          displayName: presentedDisplayName,
          emailVerified: !!user.emailVerifiedAt,
        },
        resolvedFeatures,
      })

      res.cookies.set('customer_auth_token', jwt, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 60 * 60 * 8,
      })
      res.cookies.set('customer_session_token', rawToken, {
        httpOnly: true,
        path: '/',
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 60 * 60 * 24 * 30,
      })

      return res

      return res
    } finally {
      await tenantContainer.dispose()
    }
  })
}

const loginSuccessSchema = z.object({
  ok: z.literal(true),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().email(),
    displayName: z.string(),
    emailVerified: z.boolean(),
  }),
  resolvedFeatures: z.array(z.string()),
})

const errorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})

const methodDoc: OpenApiMethodDoc = {
  summary: 'Authenticate customer credentials',
  description: 'Validates customer credentials and issues JWT + session cookies.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: loginSchema,
    description: 'Login payload with email and password.',
  },
  responses: [
    { status: 200, description: 'Login successful', schema: loginSuccessSchema },
  ],
  errors: [
    { status: 400, description: 'Validation failed', schema: errorSchema },
    { status: 401, description: 'Invalid credentials', schema: errorSchema },
    { status: 403, description: 'Request was submitted cross-site', schema: errorSchema },
    { status: 429, description: 'Too many login attempts', schema: rateLimitErrorSchema },
    { status: 500, description: 'The tenant encryption key is unavailable; generic error without a code', schema: errorSchema },
    { status: 503, description: 'Password hashing capacity temporarily exhausted; retry after the Retry-After interval', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer login',
  description: 'Handles customer authentication and session issuance.',
  methods: { POST: methodDoc },
}
