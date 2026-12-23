import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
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
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { decryptEntitiesWithFallbackScope } from '@open-mercato/shared/lib/encryption/subscriber'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { userTimeZoneSchema } from '@open-mercato/shared/lib/date-locale/validation'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { PROFILE_PASSWORD_PROOF, type ProfilePasswordProof } from '@open-mercato/core/modules/auth/lib/profilePasswordProof'
import { isReservedInternalEmail } from '@open-mercato/core/modules/auth/lib/reservedEmails'
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { sendStaffCredentialEmail } from '@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail'
import { currentPasswordRateLimit } from '@open-mercato/shared/lib/auth/currentPasswordRateLimit'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'

const logger = createLogger('auth').child({ component: 'profile' })

const profileResponseSchema = z.object({
  email: z.string().email(),
  name: z.string().nullable().optional(),
  roles: z.array(z.string()),
  timezone: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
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
    const displayName = typeof user.name === 'string' ? user.name.trim() : ''
    return NextResponse.json({
      email: String(user.email),
      name: displayName.length > 0 ? displayName : null,
      roles: auth.roles ?? [],
      timezone: user.timezone ?? null,
      updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : null,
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
    const ctx: CommandRuntimeContext & { [PROFILE_PASSWORD_PROOF]?: ProfilePasswordProof } =
      buildCommandContext(container, auth, req)
    const credentialsChanged = Boolean(parsed.data.password || emailChanged)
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
      ctx[PROFILE_PASSWORD_PROOF] = { userId: auth.sub, passwordHash: user.passwordHash }
    } else if (parsed.data.timezone === undefined) {
      return NextResponse.json({
        ok: true,
        email: String(user.email),
        updatedAt: user.updatedAt instanceof Date ? user.updatedAt.toISOString() : null,
      })
    }
    if (emailChanged && parsed.data.email) {
      const targetTenantId = user.tenantId ? String(user.tenantId) : (actorTenantId ?? null)
      if (isReservedInternalEmail(parsed.data.email, targetTenantId)) {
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
    }
    const previousIdentity = {
      id: String(user.id),
      email: String(user.email),
      tenantId: user.tenantId ? String(user.tenantId) : null,
      organizationId: user.organizationId ? String(user.organizationId) : null,
    }
    const commandBus = (container.resolve('commandBus') as CommandBus)
    const { result } = await commandBus.execute<{ id: string; email?: string; password?: string; timezone?: string | null }, User>(
      'auth.users.update',
      {
        input: {
          id: auth.sub,
          email: emailChanged ? parsed.data.email : undefined,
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
    if (!credentialsChanged) return res
    if (emailChanged) {
      await notifyPreviousEmailAddress(em, previousIdentity, translate)
    }
    const clearOptions = buildClearSessionCookieOptions()
    for (const cookie of [getStaffAuthCookieName(), getStaffSessionCookieName()]) {
      res.cookies.set(cookie, '', clearOptions)
    }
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

async function notifyPreviousEmailAddress(
  em: EntityManager,
  previous: { id: string; email: string; tenantId: string | null; organizationId: string | null },
  translate: (key: string, fallback: string) => string,
): Promise<void> {
  try {
    await sendStaffCredentialEmail(em, previous.id, {
      to: previous.email,
      subject: translate('auth.profile.emailChanged.subject', 'Your account email was changed'),
      text: translate(
        'auth.profile.emailChanged.body',
        'Your account email address was changed and existing sessions were signed out. If you did not make this change, contact your administrator immediately.',
      ),
      tenantId: previous.tenantId ?? undefined,
      organizationId: previous.organizationId,
    })
  } catch {
    logger.error('Profile email change notice failed', { code: 'auth.profile_email_notice_failed' })
    reportTelemetryError(
      new Error('[internal] Profile email change notice failed'),
      { module: 'auth', code: 'auth.profile_email_notice_failed' },
    )
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Profile settings',
  methods: {
    GET: {
      summary: 'Get current profile',
      description: 'Returns the email address, display name, roles and personal time zone for the signed-in user. The display name and time zone are null when unset.',
      responses: [
        { status: 200, description: 'Profile payload', schema: profileResponseSchema },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'No user binding in the authenticated scope', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'User not found', schema: z.object({ error: z.string() }) },
      ],
    },
    PUT: {
      summary: 'Update current profile',
      description: 'Updates the personal time zone, sign-in email address or password. A null time zone returns to the organization default. Credential changes require verification of the current password and end existing sessions. An email change notifies the previous address. Accounts without a local password manage credentials through their identity provider or administrator (403). Send the updatedAt from GET as the optimistic-lock header to reject an update over a newer change (409).',
      requestBody: {
        contentType: 'application/json',
        schema: updateSchema,
      },
      responses: [
        { status: 200, description: 'Profile updated', schema: profileUpdateResponseSchema },
        { status: 400, description: 'Invalid payload', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Interactive session required', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'User not found', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'The profile changed since it was loaded (optimistic lock conflict)', schema: z.object({ error: z.string() }) },
        { status: 429, description: 'Current password verification rate limit exceeded', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiter unavailable', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
