import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode, UniqueConstraintViolationException } from '@mikro-orm/core'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { detectLocale, resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { signupSchema } from '@open-mercato/core/modules/customer_accounts/data/validators'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerRole, CustomerUser, CustomerUserRole } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from '@open-mercato/shared/lib/ratelimit/messages'
import {
  checkAuthRateLimit,
  customerSignupRateLimitConfig,
  customerSignupIpRateLimitConfig,
} from '@open-mercato/core/modules/customer_accounts/lib/rateLimiter'
import {
  consumeCustomerAuthLinkEmailBudget,
  isCustomerAuthLinkEmailBudgetUnavailableError,
} from '@open-mercato/core/modules/customer_accounts/lib/authLinkEmailBudget'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { normalizeEmailFromBody } from '@open-mercato/core/modules/customer_accounts/lib/rateLimitIdentifier'
import { findOrganizationInTenant } from '@open-mercato/core/modules/customer_accounts/lib/organizationLookup'
import { getSecurityEmailBaseUrl, mapSecurityEmailUrlError } from '@open-mercato/shared/lib/url'
import {
  resolveTenantContext,
  TenantResolutionError,
} from '@open-mercato/core/modules/customer_accounts/lib/resolveTenantContext'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { requireCustomerPortalEnabled } from '@open-mercato/core/modules/customer_accounts/lib/portalAccess'
import { pendingSignup, signupExpiryCutoff } from '../lib/pendingSignup'
import { provisionDefaultCustomerRoles } from '../lib/defaultCustomerRoles'
import { organizationCustomerRoleSlug } from '../lib/customerRoleSlugs'
import { enqueueCustomerSignupEmail } from '../lib/signupEmailQueue'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { handleAuthRouteError } from '@open-mercato/core/modules/auth/api/routeError'

const logger = createLogger('customer_accounts').child({ component: 'signup' })

export const metadata: { path?: string; requireAuth?: boolean } = { requireAuth: false }

export async function POST(req: Request) {
  let body: unknown
  try {
    body = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    body = undefined
  }

  const rateLimitEmail = normalizeEmailFromBody(body)
  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: customerSignupIpRateLimitConfig,
    compoundConfig: customerSignupRateLimitConfig,
    compoundIdentifier: rateLimitEmail,
    isolateByIdentifierWithoutTrustedIp: true,
  })
  if (rateLimitError) return rateLimitError

  if (body === undefined) {
    return NextResponse.json({ ok: false, error: 'Invalid request body' }, { status: 400 })
  }

  const parsed = signupSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Validation failed', details: parsed.error.flatten().fieldErrors }, { status: 400 })
  }

  const { email, password, displayName } = parsed.data
  let tenantId: string
  let organizationId: string | null
  try {
    const context = await resolveTenantContext(req, parsed.data.tenantId, {
      organizationId: parsed.data.organizationId ?? null,
    })
    tenantId = context.tenantId
    organizationId = context.organizationId ?? parsed.data.organizationId ?? null
  } catch (err) {
    if (err instanceof TenantResolutionError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status })
    }
    throw err
  }
  if (!organizationId) {
    return NextResponse.json({ ok: false, error: 'organizationId is required' }, { status: 400 })
  }

  try {
    getSecurityEmailBaseUrl(req)
  } catch (error) {
    const mapped = mapSecurityEmailUrlError(error, {
      scope: 'customer_accounts.signup',
      configMessage: 'Customer signup is not configured',
    })
    if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
    throw error
  }

  const bootstrapContainer = await createRequestContainer()
  await requireCustomerPortalEnabled(bootstrapContainer, tenantId)
  const bootstrapEm = bootstrapContainer.resolve('em') as import('@mikro-orm/postgresql').EntityManager
  const orgRow = await findOrganizationInTenant(bootstrapEm, organizationId, tenantId)
  if (!orgRow) {
    return NextResponse.json({ ok: false, error: 'Registration could not be completed' }, { status: 400 })
  }

  // Capture request locale identically for known and unknown emails before branching
  // so queued delivery workers render outbound mail in the requester's language (#14973).
  const locale = await detectLocale()

  return runWithDatabaseExecutionContext({ kind: 'tenant', tenantId, source: 'public-token', operation: 'customer-signup' }, async () => {
    const container = await createRequestContainer()
    try {
      return await runWithContainerWritePin(container, tenantId, async () => {
        const customerUserService = container.resolve('customerUserService') as CustomerUserService
        const em = container.resolve('em') as import('@mikro-orm/postgresql').EntityManager

        const queueExistingAccountEmail = async (existingUser: CustomerUser): Promise<void> => {
          await enqueueCustomerSignupEmail({
            kind: 'existing-account',
            userId: existingUser.id,
            tenantId,
            organizationId: existingUser.organizationId,
            locale,
          }).catch((error) => {
            logger.error('Existing-account email enqueue failed', { err: error })
            reportTelemetryError(error, {
              module: 'customer_accounts',
              code: 'customer_accounts.signup_existing_account_email_enqueue_failed',
            })
          })
        }

        let budgetAllowed: boolean
        try {
          budgetAllowed = await consumeCustomerAuthLinkEmailBudget(container, 'signup', {
            email,
            tenantId,
            req,
          })
        } catch (error) {
          if (!isCustomerAuthLinkEmailBudgetUnavailableError(error)) throw error
          logger.error('Customer signup email budget unavailable', {
            code: 'customer_accounts.signup_email_budget_unavailable',
            tenantId,
            err: error,
          })
          reportTelemetryError(error, {
            module: 'customer_accounts',
            code: 'customer_accounts.signup_email_budget_unavailable',
            attributes: { scope: 'customer_accounts.signup', tenantId },
          })
          const { translate } = await resolveTranslations()
          return NextResponse.json(
            { ok: false, error: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
            { status: 503 },
          )
        }
        if (!budgetAllowed) {
          logger.warn?.('Customer signup email budget exhausted', {
            code: 'customer_accounts.signup_email_budget_exhausted',
            tenantId,
          })
          return NextResponse.json({ ok: true }, { status: 202 })
        }

        let existing = await customerUserService.findByEmail(email, tenantId)
        await getPasswordHasher().equalizeTiming(password ?? '')
        const now = new Date()
        const cutoff = signupExpiryCutoff(now)
        if (existing?.isActive && !existing.emailVerifiedAt
          && !existing.lastLoginAt && !existing.sessionsRevokedAt && existing.createdAt <= cutoff) {
          const retired = await em.nativeUpdate(CustomerUser, {
            id: existing.id,
            tenantId,
            organizationId: existing.organizationId,
            ...pendingSignup,
            createdAt: { $lte: cutoff },
          }, { deletedAt: now, isActive: false, passwordHash: null, sessionsRevokedAt: now })
          existing = retired === 1 ? null : await customerUserService.findByEmail(email, tenantId)
        }
        if (existing) {
          await queueExistingAccountEmail(existing)
          return NextResponse.json({ ok: true }, { status: 202 })
        }

        const signupScope = { tenantId, organizationId }
        let conflictUser: CustomerUser | null = null
        const signup = await em.transactional(async (tx) => {
          const defaultRoleFilter = { ...signupScope, isDefault: true, deletedAt: null }
          const roleLock = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const
          let defaultRole = await findOneWithDecryption(tx, CustomerRole, defaultRoleFilter, roleLock, signupScope)
          if (!defaultRole) {
            const buyer = await tx.findOne(CustomerRole, {
              ...signupScope,
              slug: { $in: ['buyer', organizationCustomerRoleSlug('buyer', organizationId)] },
            })
            if (!buyer) {
              await provisionDefaultCustomerRoles(tx, signupScope)
              defaultRole = await findOneWithDecryption(tx, CustomerRole, defaultRoleFilter, roleLock, signupScope)
            }
          }
          const user = await customerUserService.createUser(email, null, displayName, signupScope)
          if (defaultRole) tx.persist(tx.create(CustomerUserRole, { user, role: defaultRole, createdAt: new Date() }))
          await tx.persist(user).flush()
          return { user }
        }).catch(async (error: unknown) => {
          if (error instanceof UniqueConstraintViolationException) {
            const existingAfterConflict = await customerUserService.findByEmail(email, tenantId)
            if (existingAfterConflict) {
              conflictUser = existingAfterConflict
              return null
            }
          }
          throw error
        })
        if (!signup) {
          if (conflictUser) {
            await queueExistingAccountEmail(conflictUser)
          }
          return NextResponse.json({ ok: true }, { status: 202 })
        }
        const { user } = signup

        await enqueueCustomerSignupEmail({
          kind: 'verification',
          userId: user.id,
          tenantId,
          organizationId: user.organizationId ?? organizationId,
          locale,
        }).catch((error) => {
          logger.error('Verification email enqueue failed', { err: error })
          reportTelemetryError(error, {
            module: 'customer_accounts',
            code: 'customer_accounts.signup_verification_email_enqueue_failed',
          })
        })

        const userCreatedEventOptions = {
          persistent: true,
          skipPersistentSubscribersInline: true,
          tenantId,
          organizationId,
        }
        await emitCustomerAccountsEvent(
          'customer_accounts.user.created',
          {
            id: user.id,
            email: user.email,
            tenantId,
            organizationId,
            emailVerified: false,
          },
          userCreatedEventOptions,
        ).catch((error) => {
          logger.error('Signup user.created event failed', { err: error })
          reportTelemetryError(error, {
            module: 'customer_accounts',
            code: 'customer_accounts.signup_user_created_event_failed',
          })
        })

        return NextResponse.json({ ok: true }, { status: 202 })
      })
    } catch (error) {
      if (!isEncryptionUnavailableError(error)) throw error
      const { translate } = await resolveTranslations()
      return handleAuthRouteError(error, {
        scope: 'customer_accounts.signup',
        message: translate('auth.login.errors.generic', 'An error occurred. Please try again.'),
      })
    } finally {
      await container.dispose()
    }
  })
}

const signupAcceptedSchema = z.object({ ok: z.literal(true) })

const errorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})

const methodDoc: OpenApiMethodDoc = {
  summary: 'Register a new customer account',
  description: 'Accepts a signup request and always returns 202 to prevent account enumeration.',
  tags: ['Customer Authentication'],
  requestBody: {
    schema: signupSchema,
    description: 'Signup payload with email and display name. Passwords are set during email verification.',
  },
  responses: [
    { status: 202, description: 'Signup accepted', schema: signupAcceptedSchema },
  ],
  errors: [
    { status: 403, description: 'Customer portal is disabled', schema: errorSchema },
    { status: 400, description: 'Validation failed or invalid request origin', schema: errorSchema },
    { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 429, description: 'Too many signup attempts', schema: rateLimitErrorSchema },
    { status: 500, description: 'Signup email origin is not configured, or the tenant encryption key is unavailable', schema: errorSchema },
    { status: 503, description: 'Signup email budget limiter is temporarily unavailable', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Customer account registration',
  description: 'Handles customer self-registration without revealing whether the email already exists.',
  methods: { POST: methodDoc },
}
