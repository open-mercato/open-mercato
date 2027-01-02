import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { getPasswordHasher, isPasswordHasherBusyError } from '@open-mercato/shared/lib/auth/passwordHasher'
import { handleAuthRouteError, passwordHasherBusyResponse } from '@open-mercato/core/modules/auth/api/routeError'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { loginSchema, mfaRequiredResponseSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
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
import { issueCustomerSessionResponse } from '@open-mercato/core/modules/customer_accounts/lib/sessionIssuance'
import {
  captureCustomerPasswordSessionProof,
  isCustomerSessionRejectedError,
} from '@open-mercato/core/modules/customer_accounts/lib/sessionEligibility'
import { consultCustomerSecondFactorGate } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGateConsult'
import { isCustomerTenantActive } from '@open-mercato/core/modules/customer_accounts/lib/tenantEligibility'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import type { EntityManager } from '@mikro-orm/postgresql'

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

const TIMING_EQUALIZATION_CUSTOMER_USER_ID = '00000000-0000-0000-0000-000000000000'

async function equalizeFailedAttemptWrite(customerUserService: CustomerUserService): Promise<void> {
  const sentinelUser = new CustomerUser()
  sentinelUser.id = TIMING_EQUALIZATION_CUSTOMER_USER_ID
  await customerUserService.incrementFailedAttempts(sentinelUser)
}

function reportLoginEventError(error: unknown): void {
  getTelemetryRuntime()?.reportError(error, { module: 'customer_accounts', code: 'customer_accounts.login_event_failed' })
}

export async function POST(req: Request) {
  try {
    return await handlePortalLoginRequest(req)
  } catch (error) {
    if (isPasswordHasherBusyError(error)) {
      const { translate } = await resolveTranslations()
      return passwordHasherBusyResponse(translate('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.'))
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
    body = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = loginSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Invalid credentials' }, { status: 400 })
  }

  const { email, password } = parsed.data
  const { error: rateLimitError, compoundKey } = await checkAuthRateLimit({
    req,
    ipConfig: customerLoginIpRateLimitConfig,
    compoundConfig: customerLoginRateLimitConfig,
    compoundIdentifier: email,
    isolateByIdentifierWithoutTrustedIp: true,
    directModeFallbackMode: 'slowdown',
  })
  if (rateLimitError) return rateLimitError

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

  const container = await createRequestContainer()
  await requireCustomerPortalEnabled(container, tenantId)
  const customerUserService = container.resolve('customerUserService') as CustomerUserService

  const user = await customerUserService.findByEmail(email, tenantId)
  const tenantActive = await isCustomerTenantActive(container.resolve('em') as EntityManager, tenantId)

  // Equalize response timing, DB queries/writes, and error responses across every
  // failed-login branch so an attacker cannot enumerate which emails have an account in
  // this tenant. Unknown, password-less, inactive-tenant, inactive, locked, wrong-password,
  // and unverified accounts all execute the tenant lookup, a password-hash verification
  // (`equalizeTiming` on branches without a usable hash, with the configured OM_PASSWORD_HASH
  // algorithm), and a failed-attempt write (against a nil-UUID sentinel when no real user
  // counter should be incremented), and return the same generic 401 — lockout/deactivation
  // guidance is conveyed out-of-band (e.g. email), never in the synchronous response.
  if (!user || !user.passwordHash || !tenantActive) {
    await getPasswordHasher().equalizeTiming(password)
    await equalizeFailedAttemptWrite(customerUserService)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'invalid_credentials', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!user.isActive) {
    await getPasswordHasher().equalizeTiming(password)
    await equalizeFailedAttemptWrite(customerUserService)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'inactive', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (customerUserService.checkLockout(user)) {
    await getPasswordHasher().equalizeTiming(password)
    await equalizeFailedAttemptWrite(customerUserService)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'locked', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  const sessionProof = captureCustomerPasswordSessionProof(user)
  const passwordValid = await customerUserService.verifyPassword(user, password)
  if (!passwordValid) {
    await customerUserService.incrementFailedAttempts(user)
    void emitCustomerAccountsEvent('customer_accounts.login.failed', { email, reason: 'invalid_password', tenantId }, organizationEventScope(user)).catch(reportLoginEventError)
    return NextResponse.json({ ok: false, error: 'Invalid email or password' }, { status: 401 })
  }

  if (!user.emailVerifiedAt) {
    await equalizeFailedAttemptWrite(customerUserService)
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
    { status: 200, description: 'Login successful, or second factor required (enterprise security module enabled and user enrolled/enforced)', schema: z.union([loginSuccessSchema, mfaRequiredResponseSchema]) },
  ],
  errors: [
    { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 400, description: 'Validation failed', schema: errorSchema },
    { status: 401, description: 'Invalid credentials', schema: errorSchema },
    { status: 403, description: 'Request was submitted cross-site', schema: errorSchema },
    { status: 429, description: 'Too many login attempts', schema: rateLimitErrorSchema },
    { status: 500, description: 'The tenant encryption key is unavailable; generic error without a code', schema: errorSchema },
    { status: 503, description: 'Password hashing capacity temporarily exhausted (retry after the Retry-After interval), second-factor check is unavailable, or session issuance is temporarily unavailable', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer login',
  description: 'Handles customer authentication and session issuance.',
  methods: { POST: methodDoc },
}
