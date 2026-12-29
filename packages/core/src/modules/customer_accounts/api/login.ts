import { NextResponse } from 'next/server'
import { compare as bcryptCompare } from 'bcryptjs'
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
<<<<<<< HEAD
=======
import { issueCustomerSessionResponse } from '@open-mercato/core/modules/customer_accounts/lib/sessionIssuance'
import {
  captureCustomerPasswordSessionProof,
  isCustomerSessionRejectedError,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'
import { consultCustomerSecondFactorGate } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGateConsult'
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import type { EntityManager } from '@mikro-orm/postgresql'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

// Precomputed bcrypt cost-10 hash of an unknowable random 32-byte input; used to equalize
// response latency between the real-account and unknown/inactive/locked/no-hash login branches
// so account existence cannot be inferred from a timing side channel. Mirrors signup.ts.
const TIMING_EQUALIZATION_HASH = '$2b$10$.F2A6UHFzk.d8trNdfqt4OLz05Nf3IOuMmN6VJKflhD4.rz.prR8i'

function reportLoginEventError(error: unknown): void {
  getTelemetryRuntime()?.reportError(error, { module: 'customer_accounts', code: 'customer_accounts.login_event_failed' })
}

export async function POST(req: Request) {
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
  await requireCustomerPortalEnabled(container, tenantId)
  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const customerSessionService = container.resolve('customerSessionService') as CustomerSessionService
  const customerRbacService = container.resolve('customerRbacService') as CustomerRbacService

  const user = await customerUserService.findByEmail(email, tenantId)

  // Equalize response timing and error responses across every failed-login branch so an
  // attacker cannot enumerate which emails have an account in this tenant. Unknown,
  // password-less, inactive, locked, wrong-password, and unverified accounts all run a
  // bcrypt comparison and return the same generic 401 — lockout/deactivation guidance is
  // conveyed out-of-band (e.g. email), never in the synchronous response.
  if (!user || !user.passwordHash || !(await isCustomerTenantActive(container.resolve('em') as EntityManager, tenantId))) {
    await bcryptCompare(password, TIMING_EQUALIZATION_HASH)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'invalid_credentials', tenantId }).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!user.isActive) {
    await bcryptCompare(password, TIMING_EQUALIZATION_HASH)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'inactive', tenantId }).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (customerUserService.checkLockout(user)) {
    await bcryptCompare(password, TIMING_EQUALIZATION_HASH)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'locked', tenantId }).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  const sessionProof = captureCustomerPasswordSessionProof(user)
  const passwordValid = await customerUserService.verifyPassword(user, password)
  if (!passwordValid) {
    await customerUserService.incrementFailedAttempts(user)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'invalid_password', tenantId }).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!user.emailVerifiedAt) {
    void emitCustomerAccountsEvent('customer_accounts.login.failed', {
      email,
      reason: 'email_not_verified',
      tenantId,
    }).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!(await customerUserService.resetFailedAttemptsUnlessLocked(user))) {
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'locked', tenantId }).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }
  await customerUserService.updateLastLoginAt(user)

<<<<<<< HEAD
  if (compoundKey) {
    await resetAuthRateLimit(compoundKey, customerLoginRateLimitConfig)
  }

  const resolvedFeatures = await customerRbacService.getEffectiveFeatures(user.id, {
    tenantId,
    organizationId: user.organizationId,
=======
      if (!(await customerUserService.resetFailedAttemptsUnlessLocked(user))) {
        void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'locked', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
        return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
      }
      const completePasswordLoginBookkeeping = async () => {
        await customerUserService.updateLastLoginAt(user)
        // Upgrade an outdated password hash (OM_PASSWORD_HASH) while the plaintext is at hand; never
        // fails the login. Guarded because apps may override `customerUserService` with a class that predates it.
        if (typeof customerUserService.rehashPasswordIfNeeded === 'function') {
          await customerUserService.rehashPasswordIfNeeded(user, password)
        }
        if (compoundKey) {
          await resetAuthRateLimit(compoundKey, customerLoginRateLimitConfig)
        }
      }

      const gateResponse = await consultCustomerSecondFactorGate({
        container: tenantContainer,
        user,
        tenantId,
        flow: 'password',
        request: req,
      })
      if (gateResponse) {
        if (gateResponse.ok) {
          await completePasswordLoginBookkeeping()
        }
        return gateResponse
      }

      try {
        return await issueCustomerSessionResponse({
          request: req,
          user,
          tenantId,
          container: tenantContainer,
          fallbackEmail: email,
          onEventError: reportLoginEventError,
          sessionUnavailableRetry: 'same-request',
          sessionProof,
          onSessionCreated: completePasswordLoginBookkeeping,
        })
      } catch (error) {
        if (!isCustomerSessionRejectedError(error)) throw error
        await emitCustomerAccountsEvent('customer_accounts.login.failed', {
          email,
          reason: 'invalid_credentials',
          tenantId,
        }, organizationEventScope(user)).catch(reportLoginEventError)
        return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
      }
    } finally {
      await tenantContainer.dispose()
    }
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))
  })

  const ip = getClientIp(req, 0)
  const userAgent = req.headers.get('user-agent') || null
  const { rawToken, jwt, session } = await customerSessionService.createSession(user, resolvedFeatures, ip, userAgent)

  void emitCustomerAccountsEvent('customer_accounts.login.success', {
    id: user.id,
    email: user.email,
    tenantId,
    organizationId: user.organizationId,
  }).catch(reportLoginEventError)

  const res = NextResponse.json({
    ok: true,
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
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
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer login',
  description: 'Handles customer authentication and session issuance.',
  methods: { POST: methodDoc },
}
