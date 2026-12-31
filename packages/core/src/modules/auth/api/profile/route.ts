import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CommandInterceptorError, getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { getAllCommandInterceptorInstances } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { runCommandInterceptorsBefore } from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  buildClearSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { decryptEntitiesWithFallbackScope } from '@open-mercato/shared/lib/encryption/subscriber'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { userTimeZoneSchema } from '@open-mercato/shared/lib/date-locale/validation'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { PROFILE_PASSWORD_PROOF, type ProfilePasswordProof } from '@open-mercato/core/modules/auth/lib/profilePasswordProof'
import { isReservedInternalEmail } from '@open-mercato/core/modules/auth/lib/reservedEmails'
import { computeEmailHash, emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { isCrossSiteBrowserRequest, mapSecurityEmailUrlError, toSecurityEmailUrl } from '@open-mercato/shared/lib/url'
import { withTenantHintUrl } from '@open-mercato/core/modules/auth/lib/tenantHint'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isEmailDeliveryDisabled } from '@open-mercato/shared/lib/email/config'
import { sendStaffCredentialEmailWithResult } from '@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail'
import ConfirmEmailChangeEmail from '@open-mercato/core/modules/auth/emails/ConfirmEmailChangeEmail'
import {
  PROFILE_PENDING_EMAIL_CHANGE,
  createPendingEmailChangeRequest,
  findActivePendingEmailChange,
  notifyPreviousEmailChangeRequested,
  revokeEmailChangeRequest,
  type CreatedEmailChangeRequest,
  type ProfilePendingEmailChangeRequest,
} from '@open-mercato/core/modules/auth/lib/profileEmailChange'
import { currentPasswordRateLimit } from '@open-mercato/shared/lib/auth/currentPasswordRateLimit'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'

const logger = createLogger('auth').child({ component: 'profile' })

const profileResponseSchema = z.object({
  email: z.string().email(),
  name: z.string().nullable().optional(),
  roles: z.array(z.string()),
  timezone: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
  pendingEmail: z.string().email().nullable().optional(),
  pendingEmailExpiresAt: z.string().nullable().optional(),
})

const passwordSchema = buildPasswordSchema()

const updateSchemaBase = z.object({
  email: z.string().email().optional(),
  currentPassword: z.string().min(1).optional(),
  password: passwordSchema.optional(),
  timezone: userTimeZoneSchema,
})

function buildUpdateSchema(translate: (key: string, fallback: string) => string) {
  return updateSchemaBase.superRefine((data, ctx) => {
    if (!data.email && !data.password && data.timezone === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: translate(
          'auth.profile.form.errors.emailOrPasswordRequired',
          'Provide an email or password.',
        ),
        path: ['email'],
      })
    }
    if (data.currentPassword && !data.password && !data.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: translate(
          'auth.profile.form.errors.newPasswordRequired',
          'New password is required.',
        ),
        path: ['password'],
      })
    }
  })
}

const updateSchema = buildUpdateSchema((_key, fallback) => fallback)

const profileUpdateResponseSchema = z.object({
  ok: z.literal(true),
  email: z.string().email(),
  pendingEmail: z.string().email().optional(),
  emailChangePending: z.boolean().optional(),
  emailChangeExpiresAt: z.string().optional(),
  timezone: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
})

export const metadata = {
  GET: { requireAuth: true },
  PUT: { requireAuth: true },
}

function buildCommandContext(container: Awaited<ReturnType<typeof createRequestContainer>>, auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>, req: Request): CommandRuntimeContext {
  return {
    container,
    auth,
    organizationScope: null,
    selectedOrganizationId: auth.orgId ?? null,
    organizationIds: auth.orgId ? [auth.orgId] : null,
    request: req,
  }
}

function clearAuthCookies(res: NextResponse): void {
  const clearOptions = buildClearSessionCookieOptions()
  for (const cookie of [getStaffAuthCookieName(), getStaffSessionCookieName()]) {
    res.cookies.set(cookie, '', clearOptions)
  }
}

async function resolveUserFeaturesForInterceptors(
  ctx: CommandRuntimeContext,
): Promise<string[]> {
  if (!ctx.auth?.sub) return []
  try {
    const rbacService = ctx.container.resolve<RbacService>('rbacService', { allowUnregistered: true })
    if (!rbacService || typeof rbacService.loadAcl !== 'function') return []
    const acl = await rbacService.loadAcl(ctx.auth.sub, {
      tenantId: ctx.auth.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
    })
    return acl.isSuperAdmin ? ['*'] : (acl.features ?? [])
  } catch {
    return []
  }
}

async function runEmailChangeInterceptors(
  ctx: CommandRuntimeContext,
  input: { id: string; email: string; password?: string; timezone?: string | null },
): Promise<void> {
  const allInterceptors = getAllCommandInterceptorInstances()
  if (!allInterceptors.length) return
  const userFeatures = await resolveUserFeaturesForInterceptors(ctx)
  const interceptorCtx: CommandInterceptorContext = {
    commandId: 'auth.users.update',
    auth: ctx.auth ?? null,
    selectedOrganizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    container: ctx.container,
    organizationScope: ctx.organizationScope ?? null,
    request: ctx.request ?? null,
  }
  const beforeResult = await runCommandInterceptorsBefore(
    allInterceptors,
    'auth.users.update',
    input,
    interceptorCtx,
    userFeatures,
  )
  if (!beforeResult.ok) {
    const blocked = beforeResult.error!
    throw new CommandInterceptorError(blocked.message, {
      status: blocked.status,
      body: blocked.body,
    })
  }
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  try {
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager)
    const userId = await resolveUserDataSubject(em, auth)
    if (!userId) {
      return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
    }
    const user = await findOneWithDecryption(
      em,
      User,
      {
        id: userId,
        deletedAt: null,
        ...(auth.isApiKey ? { tenantId: auth.tenantId, ...(auth.orgId ? { organizationId: auth.orgId } : {}) } : {}),
      },
      undefined,
      { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null },
    )
    if (!user) {
      return NextResponse.json({ error: translate('auth.users.form.errors.notFound', 'User not found') }, { status: 404 })
    }
    const pendingEmailChange = !auth.isApiKey
      ? await findActivePendingEmailChange(em, user)
      : null
    const displayName = typeof user.name === 'string' ? user.name.trim() : ''
    return NextResponse.json({
      email: String(user.email),
      name: displayName.length > 0 ? displayName : null,
      roles: auth.roles ?? [],
      timezone: user.timezone ?? null,
      updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : null,
      ...(pendingEmailChange
        ? {
            pendingEmail: pendingEmailChange.newEmail,
            pendingEmailExpiresAt: pendingEmailChange.expiresAt.toISOString(),
          }
        : {}),
    })
  } catch (err) {
    if (isEncryptionUnavailableError(err)) throw err
    logger.error('Profile load failed', { err })
    return NextResponse.json({ error: translate('auth.profile.form.errors.load', 'Failed to load profile.') }, { status: 400 })
  }
}

export async function PUT(req: Request) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  if (auth.isApiKey || isCrossSiteBrowserRequest(req)) {
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  try {
    const body = await req.json().catch(() => ({}))
    const parsed = buildUpdateSchema(translate).safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: translate('auth.profile.form.errors.invalid', 'Invalid profile update.'),
          // Shared schemas (the time zone one) report i18n keys; translate them like the inline ones.
          issues: parsed.error.issues.map((issue) => ({ ...issue, message: translate(issue.message, issue.message) })),
        },
        { status: 400 },
      )
    }
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager)
    const authService = container.resolve('authService') as AuthService
    const actorTenantId = typeof auth.actorTenantId === 'string' ? auth.actorTenantId : auth.tenantId
    const actorOrganizationId = typeof auth.actorOrgId === 'string' ? auth.actorOrgId : auth.orgId
    const user = await findOneWithDecryption(
      em,
      User,
      { id: auth.sub, deletedAt: null },
      undefined,
      { tenantId: actorTenantId ?? null, organizationId: actorOrganizationId ?? null },
    )
    if (!user) {
      return NextResponse.json({ error: translate('auth.users.form.errors.notFound', 'User not found') }, { status: 404 })
    }
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: 'auth.user',
      resourceId: auth.sub,
      current: user.updatedAt,
      request: req,
    })
    const emailChanged = parsed.data.email !== undefined && parsed.data.email !== user.email
    const passwordChanged = Boolean(parsed.data.password)
    const ctx: CommandRuntimeContext & {
      [PROFILE_PASSWORD_PROOF]?: ProfilePasswordProof
      [PROFILE_PENDING_EMAIL_CHANGE]?: ProfilePendingEmailChangeRequest
    } = buildCommandContext(container, auth, req)
    const credentialsChanged = Boolean(passwordChanged || emailChanged)
    let passwordLimit: ReturnType<typeof currentPasswordRateLimit> | undefined
    if (credentialsChanged) {
      if (!user.passwordHash) {
        return NextResponse.json(
          {
            error: translate(
              'auth.profile.form.errors.managedIdentity',
              'Manage this account’s email and credentials through your identity provider or administrator.',
            ),
          },
          { status: 403 },
        )
      }
      const currentPassword = parsed.data.currentPassword ?? ''
      if (currentPassword) {
        passwordLimit = currentPasswordRateLimit(container, 'staff', auth, translate)
        const blocked = await passwordLimit.check()
        if (blocked) return blocked
      }
      const verified = currentPassword && await authService.verifyPassword(user, currentPassword)
      if (!verified || !user.passwordHash) {
        const message = currentPassword ? translate(
          'auth.profile.form.errors.currentPasswordInvalid',
          'Current password is incorrect.',
        ) : translate(
          'auth.profile.form.errors.currentPasswordRequired',
          'Current password is required.',
        )
        const missingPasswordConfirmation = parsed.data.password !== undefined && !currentPassword
        const issue = { path: ['currentPassword'], message }
        return NextResponse.json(
          {
            error: missingPasswordConfirmation
              ? translate('auth.profile.form.errors.invalid', 'Invalid profile update.')
              : message,
            issues: [missingPasswordConfirmation ? { code: z.ZodIssueCode.custom, ...issue } : issue],
          },
          { status: 400 },
        )
      }
      ctx[PROFILE_PASSWORD_PROOF] = Object.freeze({ userId: auth.sub, passwordHash: user.passwordHash })
    } else if (parsed.data.timezone === undefined) {
      return NextResponse.json({
        ok: true,
        email: String(user.email),
        updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : null,
      })
    }

    const previousIdentity = {
      id: String(user.id),
      email: String(user.email),
      tenantId: user.tenantId ? String(user.tenantId) : null,
      organizationId: user.organizationId ? String(user.organizationId) : null,
    }

    if (emailChanged && parsed.data.email) {
      const requestedEmail = parsed.data.email
      const targetTenantId = previousIdentity.tenantId ?? (actorTenantId ?? null)
      if (isReservedInternalEmail(requestedEmail, targetTenantId)) {
        const message = translate('auth.users.errors.emailReserved', 'This email address is reserved for system use.')
        return NextResponse.json(
          {
            error: message,
            fieldErrors: { email: message },
            issues: [{ path: ['email'], message }],
          },
          { status: 400 },
        )
      }

      const duplicate = await findOneWithDecryption(
        em,
        User,
        {
          $or: [{ email: requestedEmail }, { emailHash: { $in: emailHashLookupValues(requestedEmail) } }],
          deletedAt: null,
          tenantId: targetTenantId,
          id: { $ne: String(user.id) },
        } as FilterQuery<User>,
        undefined,
        { tenantId: null, organizationId: null },
      )
      if (duplicate && String(duplicate.id) !== String(user.id)) {
        const message = translate('auth.users.errors.emailExists', 'Email already in use')
        return NextResponse.json(
          {
            error: message,
            fieldErrors: { email: message },
            issues: [{ path: ['email'], message }],
          },
          { status: 400 },
        )
      }

      await runEmailChangeInterceptors(ctx, {
        id: auth.sub,
        email: requestedEmail,
        password: parsed.data.password,
        ...(parsed.data.timezone !== undefined ? { timezone: parsed.data.timezone } : {}),
      })

      let confirmUrlTemplate: string
      try {
        confirmUrlTemplate = toSecurityEmailUrl(req, '/confirm-email-change/__token__')
      } catch (error) {
        const mapped = mapSecurityEmailUrlError(error, {
          scope: 'auth.profile.emailChange',
          configMessage: translate(
            'auth.profile.form.errors.emailConfirmationUnavailable',
            'Email delivery is unavailable, so your email address cannot be changed right now. Contact your administrator to update your email address.',
          ),
        })
        if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
        throw error
      }

      const mailUnavailableMessage = translate(
        'auth.profile.form.errors.emailConfirmationUnavailable',
        'Email delivery is unavailable, so your email address cannot be changed right now. Contact your administrator to update your email address.',
      )
      if (isEmailDeliveryDisabled()) {
        return NextResponse.json({ error: mailUnavailableMessage }, { status: 503 })
      }

      const expectedScope = Object.freeze({
        userId: String(user.id),
        tenantId: previousIdentity.tenantId,
        organizationId: previousIdentity.organizationId,
        previousEmailHash: user.emailHash ?? computeEmailHash(previousIdentity.email),
      })
      const credentialProof = Object.freeze({
        userId: auth.sub,
        passwordHash: user.passwordHash!,
        tenantId: expectedScope.tenantId,
        organizationId: expectedScope.organizationId,
        previousEmailHash: expectedScope.previousEmailHash,
      })

      let effectiveTimezone: string | null | undefined = parsed.data.timezone !== undefined ? (user.timezone ?? null) : undefined
      let effectiveUpdatedAt: string | null = user.updatedAt instanceof Date ? user.updatedAt.toISOString() : null
      let createdPending: CreatedEmailChangeRequest
      if (passwordChanged || parsed.data.timezone !== undefined) {
        const pendingEmailChange: ProfilePendingEmailChangeRequest = {
          newEmail: requestedEmail,
          expectedScope,
        }
        ctx[PROFILE_PENDING_EMAIL_CHANGE] = pendingEmailChange
        const commandBus = (container.resolve('commandBus') as CommandBus)
        const { result } = await commandBus.execute<{ id: string; email?: string; password?: string; timezone?: string | null }, User>(
          'auth.users.update',
          {
            input: {
              id: auth.sub,
              email: undefined,
              password: parsed.data.password,
              ...(parsed.data.timezone !== undefined ? { timezone: parsed.data.timezone } : {}),
            },
            ctx,
          },
        )
        await decryptEntitiesWithFallbackScope(result, {
          em,
          tenantId: actorTenantId ?? null,
          organizationId: actorOrganizationId ?? null,
        })
        if (parsed.data.timezone !== undefined) effectiveTimezone = result.timezone ?? null
        effectiveUpdatedAt = result.updatedAt instanceof Date ? result.updatedAt.toISOString() : null
        if (!pendingEmailChange.created) {
          throw new Error('[internal] Combined profile update did not create pending email change request')
        }
        createdPending = pendingEmailChange.created
      } else {
        createdPending = await createPendingEmailChangeRequest(em, {
          user,
          newEmail: requestedEmail,
          credentialProof,
        })
      }

      const { rawToken, record } = createdPending

      const confirmUrl = withTenantHintUrl(
        confirmUrlTemplate.replace('__token__', rawToken),
        previousIdentity.tenantId,
      )
      const subject = translate('auth.email.confirmEmailChange.subject', 'Confirm your new email address')
      const copy = {
        preview: translate('auth.email.confirmEmailChange.preview', 'Confirm your new sign-in email address'),
        title: translate('auth.email.confirmEmailChange.title', 'Confirm your new email address'),
        body: translate(
          'auth.email.confirmEmailChange.body',
          'You requested to change your sign-in email address. Open the link below and confirm the change within 60 minutes. Your current email address stays active until you confirm.',
        ),
        cta: translate('auth.email.confirmEmailChange.cta', 'Confirm new email address'),
        hint: translate(
          'auth.email.confirmEmailChange.hint',
          'If you did not request this change, you can safely ignore this email.',
        ),
      }

      try {
        const deliveryResult = await sendStaffCredentialEmailWithResult(em, previousIdentity.id, {
          to: requestedEmail,
          subject,
          react: ConfirmEmailChangeEmail({ confirmUrl, copy }),
          tenantId: previousIdentity.tenantId ?? undefined,
          organizationId: previousIdentity.organizationId,
          delivery: 'sync',
        })
        if (deliveryResult.status === 'skipped') {
          throw new Error('[internal] Email delivery skipped for email change confirmation')
        }
      } catch {
        await revokeEmailChangeRequest(em, record.id)
        logger.error('Profile email change confirmation send failed', { code: 'auth.profile_email_confirm_send_failed' })
        reportTelemetryError(
          new Error('[internal] Profile email change confirmation send failed'),
          { module: 'auth', code: 'auth.profile_email_confirm_send_failed' },
        )
        const errorRes = NextResponse.json({ error: mailUnavailableMessage }, { status: 503 })
        if (passwordChanged) clearAuthCookies(errorRes)
        return errorRes
      }

      await passwordLimit?.reset()
      await notifyPreviousEmailChangeRequested(em, previousIdentity, translate)

      const pendingRes = NextResponse.json({
        ok: true,
        email: previousIdentity.email,
        pendingEmail: requestedEmail,
        emailChangePending: true,
        emailChangeExpiresAt: record.expiresAt.toISOString(),
        ...(parsed.data.timezone !== undefined ? { timezone: effectiveTimezone ?? null } : {}),
        updatedAt: effectiveUpdatedAt,
      })
      if (passwordChanged) clearAuthCookies(pendingRes)
      return pendingRes
    }

    const commandBus = (container.resolve('commandBus') as CommandBus)
    const { result } = await commandBus.execute<{ id: string; email?: string; password?: string; timezone?: string | null }, User>(
      'auth.users.update',
      {
        input: {
          id: auth.sub,
          email: undefined,
          password: parsed.data.password,
          ...(parsed.data.timezone !== undefined ? { timezone: parsed.data.timezone } : {}),
        },
        ctx,
      },
    )
    await passwordLimit?.reset()
    await decryptEntitiesWithFallbackScope(result, {
      em,
      tenantId: actorTenantId ?? null,
      organizationId: actorOrganizationId ?? null,
    })
    const res = NextResponse.json({
      ok: true,
      email: String(result.email),
      ...(parsed.data.timezone !== undefined ? { timezone: result.timezone ?? null } : {}),
      updatedAt: result.updatedAt instanceof Date ? result.updatedAt.toISOString() : null,
    })
    if (!passwordChanged) return res
    clearAuthCookies(res)
    return res
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('Profile update failed', { err })
    return NextResponse.json({ error: translate('auth.profile.form.errors.save', 'Failed to update profile.') }, { status: 400 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Profile settings',
  methods: {
    GET: {
      summary: 'Get current profile',
      description: 'Returns the email address, display name, roles, personal time zone, and any active pending email change for the signed-in user. The display name and time zone are null when unset.',
      responses: [
        { status: 200, description: 'Profile payload', schema: profileResponseSchema },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'No user binding in the authenticated scope', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'User not found', schema: z.object({ error: z.string() }) },
      ],
    },
    PUT: {
      summary: 'Update current profile',
      description: 'Updates the personal time zone or password, or initiates a confirmed sign-in email change. A null time zone returns to the organization default. Password and email changes require verification of the current password. Email changes keep the current email active, store a hashed expiring single-use token, email a confirmation link to the new address and a notice to the old address, and fail closed (503) when outbound mail is unavailable. Password changes end existing sessions immediately. Accounts without a local password manage credentials through their identity provider or administrator (403). Send the updatedAt from GET as the optimistic-lock header to reject an update over a newer change (409).',
      requestBody: {
        contentType: 'application/json',
        schema: updateSchema,
      },
      responses: [
        { status: 200, description: 'Profile updated or email change confirmation sent', schema: profileUpdateResponseSchema },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Interactive session required or domain managed by SSO', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'User not found', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'The profile changed since it was loaded (optimistic lock conflict)', schema: z.object({ error: z.string() }) },
        { status: 429, description: 'Current password verification rate limit exceeded', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiter or outbound email delivery unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
