import { requestPasswordResetSchema } from '@open-mercato/core/modules/auth/data/validators'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { after, NextResponse } from 'next/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { User } from '@open-mercato/core/modules/auth/data/entities'
import { findActiveStaffTenantIds, isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import {
  MAX_UNHINTED_STAFF_RESET_TARGETS,
  classifyStaffCandidatesByTenantActivity,
  filterAndSortStaffResetCandidates,
  isEligibleStaffResetTarget,
} from '@open-mercato/core/modules/auth/lib/multiTenantEmail'
import { sendStaffCredentialEmail } from '@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail'
import ResetPasswordEmail from '@open-mercato/core/modules/auth/emails/ResetPasswordEmail'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import notificationTypes from '@open-mercato/core/modules/auth/notifications'
import { z } from 'zod'
import { rateLimitErrorSchema, shouldBypassRateLimitInTestMode } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { consumeStaffResetEmailBudget } from '@open-mercato/core/modules/auth/lib/resetEmailBudget'
import { mapSecurityEmailUrlError, toSecurityEmailUrl } from '@open-mercato/shared/lib/url'
import { withTenantHintUrl } from '@open-mercato/core/modules/auth/lib/tenantHint'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'

const logger = createLogger('auth').child({ component: 'reset' })

type IssuedReset = NonNullable<Awaited<ReturnType<AuthService['requestPasswordReset']>>>

const resetRateLimitConfig = readEndpointRateLimitConfig('RESET', {
  points: 3, duration: 60, blockDuration: 60, keyPrefix: 'reset',
})
const resetIpRateLimitConfig = readEndpointRateLimitConfig('RESET_IP', {
  points: 10, duration: 60, blockDuration: 60, keyPrefix: 'reset-ip',
})
// validation via requestPasswordResetSchema

async function findStaffResetCandidates(
  authService: AuthService,
  email: string,
  tenantId?: string,
): Promise<{ candidates: User[]; useDirectTenantLookup: boolean }> {
  if (tenantId) {
    const user = await authService.findUserByEmailAndTenant(email, tenantId)
    if (!user || !isEligibleStaffResetTarget(user)) {
      return { candidates: [], useDirectTenantLookup: true }
    }
    return { candidates: [user], useDirectTenantLookup: true }
  }
  const users = await authService.findUsersByEmail(email)
  const candidates = filterAndSortStaffResetCandidates(users)
  // Keep single-row unhinted calls identical (`tenantId = undefined`) so
  // single-tenant callers retain exact compatibility; when multiple rows share
  // the address (including filtered deactivated rows), pass each target's
  // tenantId so `requestPasswordReset` resolves each account unambiguously.
  return { candidates, useDirectTenantLookup: users.length > 1 }
}

export async function POST(req: Request) {
  const form = await req.formData()
  const email = String(form.get('email') ?? '')
  // Rate limit — IP and compound IP+email layers, checked before validation and DB work.
  // Per-recipient outbound mail is capped later, after a real account is found, so invalid
  // requests cannot lock a victim out of password reset.
  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: resetIpRateLimitConfig,
    compoundConfig: resetRateLimitConfig,
    compoundIdentifier: email,
    isolateByIdentifierWithoutTrustedIp: true,
  })
  if (rateLimitError) return rateLimitError
  const bypassEmailBudget = typeof shouldBypassRateLimitInTestMode === 'function'
    ? shouldBypassRateLimitInTestMode(req, process.env, 'OM_TEST_AUTH_RATE_LIMIT_MODE')
    : false
  const tenantIdField = form.get('tenantId')
  const parsed = requestPasswordResetSchema.safeParse({
    email,
    tenantId: tenantIdField === null ? undefined : tenantIdField,
  })
  if (!parsed.success) {
    const fieldErrors = parsed.error.flatten().fieldErrors
    return NextResponse.json({ error: 'Validation failed', fieldErrors }, { status: 422 })
  }
  let resetUrlTemplate: string
  try {
    resetUrlTemplate = toSecurityEmailUrl(req, '/reset/__token__')
  } catch (error) {
    const mapped = mapSecurityEmailUrlError(error, {
      scope: 'auth.reset',
      configMessage: 'Password reset is not configured',
    })
    if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
    throw error
  }
  const { email: requestedEmail, tenantId: requestedTenantId } = parsed.data
  after(async () => {
    try {
      const issuedResets = await runWithFreshDatabaseExecutionContext(
        { kind: 'identity', tenantId: null, source: 'identity', operation: 'auth.reset' },
        () => runWithCacheTenant(null, () => runInOwnedRequestScope(async () => {
          const container = await createRequestContainer()
          const authService = container.resolve<AuthService>('authService')
          const em = container.resolve<EntityManager | null>('em')
          const { candidates, useDirectTenantLookup } = await findStaffResetCandidates(
            authService,
            requestedEmail,
            requestedTenantId,
          )
          if (candidates.length === 0) return []
          // Filter inactive/soft-deleted tenants BEFORE capping at
          // MAX_UNHINTED_STAFF_RESET_TARGETS so stale inactive tenants can never
          // evict an active tenant from receiving password reset links, using
          // bounded bulk tenant resolution to avoid O(N) serialized DB lookups.
          let activeTargets: User[]
          if (em) {
            const { activeCandidates } = await classifyStaffCandidatesByTenantActivity({
              candidates,
              targetActiveCount: MAX_UNHINTED_STAFF_RESET_TARGETS,
              isTenantActive: (candidateTenantId) => isStaffTenantActive(em, candidateTenantId),
              resolveActiveTenantIds: (candidateTenantIds) => findActiveStaffTenantIds(em, candidateTenantIds),
              onLookupError: (error) => {
                reportResetFailure(
                  'Password reset background work failed',
                  isEncryptionUnavailableError(error) ? 'auth.encryption_unavailable' : 'auth.reset_failed',
                )
              },
            })
            activeTargets = activeCandidates.slice(0, MAX_UNHINTED_STAFF_RESET_TARGETS)
          } else {
            activeTargets = candidates.slice(0, MAX_UNHINTED_STAFF_RESET_TARGETS)
          }
          if (activeTargets.length === 0) return []
          const resets: IssuedReset[] = []
          for (const target of activeTargets) {
            // Enforce the per-recipient outbound email budget per target
            // (oldest-first) so colliding tenants cannot amplify outbound mail
            // past RESET_EMAIL_RECIPIENT.points.
            if (!bypassEmailBudget) {
              const allowed = await consumeStaffResetEmailBudget(container, { email: requestedEmail })
              if (!allowed) {
                logger.warn('Staff password reset email budget exhausted', {
                  code: 'auth.reset_email_budget_exhausted',
                })
                break
              }
            }
            try {
              let issued: IssuedReset | null = null
              if (requestedTenantId) {
                issued = await authService.requestPasswordReset(requestedEmail, requestedTenantId)
              } else if (!useDirectTenantLookup) {
                issued = await authService.requestPasswordReset(requestedEmail, undefined)
                // Handle concurrent colliding insert between lookup and issuance.
                if (!issued) {
                  if (target.tenantId) {
                    issued = await authService.requestPasswordReset(requestedEmail, String(target.tenantId))
                  } else if (typeof authService.requestPasswordResetForUser === 'function') {
                    issued = await authService.requestPasswordResetForUser(target)
                  }
                }
              } else if (target.tenantId) {
                issued = await authService.requestPasswordReset(requestedEmail, String(target.tenantId))
              } else if (typeof authService.requestPasswordResetForUser === 'function') {
                issued = await authService.requestPasswordResetForUser(target)
              }
              if (issued) resets.push(issued)
            } catch (error) {
              reportResetFailure(
                'Password reset background work failed',
                isEncryptionUnavailableError(error) ? 'auth.encryption_unavailable' : 'auth.reset_failed',
              )
            }
          }
          return resets
        })),
      )
      for (const reset of issuedResets) {
        try {
          const tenantId = reset.user.tenantId ? String(reset.user.tenantId) : null
          await runWithFreshDatabaseExecutionContext(
            tenantId
              ? { kind: 'tenant', tenantId, source: 'api', operation: 'auth.reset' }
              : { kind: 'identity', tenantId: null, source: 'identity', operation: 'auth.reset' },
            () => runWithCacheTenant(tenantId, () =>
              runInOwnedRequestScope(() => deliverReset(reset, requestedEmail, resetUrlTemplate))),
          )
        } catch (error) {
          reportResetFailure(
            'Password reset background work failed',
            isEncryptionUnavailableError(error) ? 'auth.encryption_unavailable' : 'auth.reset_failed',
          )
        }
      }
    } catch (error) {
      reportResetFailure(
        'Password reset background work failed',
        isEncryptionUnavailableError(error) ? 'auth.encryption_unavailable' : 'auth.reset_failed',
      )
    }
  })
  return NextResponse.json({ ok: true })
}

function reportResetFailure(message: string, code: string): void {
  logger.error(message, { code })
  reportTelemetryError(new Error(message), { module: 'auth', code })
}

async function deliverReset(
  reset: IssuedReset,
  requestedEmail: string,
  resetUrlTemplate: string,
): Promise<void> {
  const container = await createRequestContainer()
  const { user, token } = reset
  const userId = String(user.id)
  const tenantId = user.tenantId ? String(user.tenantId) : null
  const organizationId = user.organizationId ? String(user.organizationId) : null
  const resetUrl = withTenantHintUrl(resetUrlTemplate.replace('__token__', token), tenantId)
  const audit = emitAuthEvent('auth.password.reset.requested', {
    id: userId,
    tenantId,
    organizationId,
    at: new Date().toISOString(),
  }, { persistent: true, tenantId, organizationId }).catch(() => {
    reportResetFailure('Failed to emit password reset event', 'auth.reset_event_failed')
  })

  try {
    await sendResetEmail(container.resolve<EntityManager>('em'), user, requestedEmail, resetUrl)
  } catch {
    reportResetFailure('Failed to send reset email', 'auth.reset_email_failed')
  }

  try {
    if (tenantId) {
      const notificationService = resolveNotificationService(container)
      const typeDef = notificationTypes.find((type) => type.type === 'auth.password_reset.requested')
      if (typeDef) {
        const notificationInput = buildNotificationFromType(typeDef, {
          recipientUserId: userId,
          sourceEntityType: 'auth:user',
          sourceEntityId: userId,
        })
        await notificationService.create(notificationInput, { tenantId, organizationId })
      }
    }
  } catch {
    reportResetFailure('Failed to create reset notification', 'auth.reset_notification_failed')
  }
  await audit
}

async function sendResetEmail(
  em: EntityManager,
  user: IssuedReset['user'],
  requestedEmail: string,
  resetUrl: string,
): Promise<void> {
  const { translate } = await resolveTranslations()
  const subject = translate('auth.email.resetPassword.subject', 'Reset your password')
  const copy = {
    preview: translate('auth.email.resetPassword.preview', 'Reset your password'),
    title: translate('auth.email.resetPassword.title', 'Reset your password'),
    body: translate('auth.email.resetPassword.body', 'Click the link below to set a new password. This link will expire in 60 minutes.'),
    cta: translate('auth.email.resetPassword.cta', 'Set a new password'),
    hint: translate('auth.email.resetPassword.hint', "If you didn't request this, you can safely ignore this email."),
  }

  await sendStaffCredentialEmail(em, String(user.id), {
    to: isEncryptedPayloadShape(user.email) ? requestedEmail : user.email,
    subject,
    react: ResetPasswordEmail({ resetUrl, copy }),
    tenantId: user.tenantId ? String(user.tenantId) : undefined,
    organizationId: user.organizationId ? String(user.organizationId) : null,
  })
}

export const metadata = { requireAuth: false }

const passwordResetResponseSchema = z.object({
  ok: z.literal(true),
})

const passwordResetErrorSchema = z.object({
  ok: z.literal(false).optional(),
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Request password reset',
  methods: {
    POST: {
      summary: 'Send reset email',
      description: 'Requests a password reset email for the given account. The endpoint always returns `ok: true` to avoid leaking account existence.',
      requestBody: {
        contentType: 'application/x-www-form-urlencoded',
        schema: requestPasswordResetSchema,
      },
      responses: [
        { status: 200, description: 'Reset request accepted', schema: passwordResetResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request origin', schema: passwordResetErrorSchema },
        { status: 429, description: 'Too many password reset requests', schema: rateLimitErrorSchema },
        { status: 500, description: 'Password reset email origin is not configured', schema: passwordResetErrorSchema },
      ],
    },
  },
}
