import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { User, PasswordReset } from '@open-mercato/core/modules/auth/data/entities'
import { sendStaffCredentialEmail } from '@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail'
import InviteUserEmail from '@open-mercato/core/modules/auth/emails/InviteUserEmail'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { INVITE_TOKEN_TTL_MS } from '@open-mercato/core/modules/auth/lib/inviteToken'
import { getSecurityEmailBaseUrl, mapSecurityEmailUrlError } from '@open-mercato/shared/lib/url'
import { generateAuthToken, hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { assertActorCanAccessUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest, type OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('auth').child({ component: 'users-resend-invite' })

const resendInviteRateLimitConfig = readEndpointRateLimitConfig('RESEND_INVITE', {
  points: 3, duration: 300, blockDuration: 300, keyPrefix: 'resend-invite',
})

const requestSchema = z.object({
  id: z.string().uuid(),
})

const responseSchema = z.object({
  ok: z.literal(true),
})

const errorSchema = z.object({
  error: z.string(),
})

const validationErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['auth.users.create'] },
}

function resolveScopedOrganizationId(scope: OrganizationScope): string | null {
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length > 0) {
    return scope.filterIds[0] ?? null
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length > 0) {
    return scope.allowedIds[0] ?? null
  }
  return null
}

export async function POST(req: Request, ctx?: { auth?: AuthContext }) {
  const auth = ctx?.auth ?? await getAuthFromRequest(req)
  if (!auth?.sub) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: resendInviteRateLimitConfig,
  })
  if (rateLimitError) return rateLimitError

  const body = await readJsonSafe(req, {})
  const parsed = requestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', fieldErrors: parsed.error.flatten().fieldErrors },
      { status: 422 },
    )
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const rbacService = container.resolve('rbacService') as RbacService
  const { translate } = await resolveTranslations()

  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId: auth.tenantId ?? null,
  })
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (organizationScope.selectionRejected) {
    return NextResponse.json(
      {
        error: translate(
          'api.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { status: 422 },
    )
  }

  const effectiveTenantId = organizationScope.tenantId ?? auth.tenantId ?? null
  const effectiveOrganizationId = resolveScopedOrganizationId(organizationScope)

  let isSuperAdmin = false
  try {
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: effectiveTenantId,
      organizationId: effectiveOrganizationId,
    })
    isSuperAdmin = !!acl?.isSuperAdmin
  } catch (err) {
    logger.error('Failed to resolve rbac', { err })
    reportTelemetryError(err, { module: 'auth', code: 'auth.resend_invite_rbac_failed' })
  }

  try {
    await assertActorCanAccessUserTarget({
      em,
      rbacService,
      actorUserId: auth.sub,
      tenantId: auth.tenantId ?? null,
      organizationId: effectiveOrganizationId,
      targetUserId: parsed.data.id,
      actorIsSuperAdmin: isSuperAdmin,
      organizationScope,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  const where: Record<string, unknown> = { id: parsed.data.id, deletedAt: null }
  if (!isSuperAdmin) {
    if (!auth.tenantId) return NextResponse.json({ error: translate('auth.users.errors.notFound', 'User not found') }, { status: 404 })
    where.tenantId = auth.tenantId
    if (Array.isArray(organizationScope.allowedIds)) {
      where.organizationId = { $in: organizationScope.allowedIds }
    }
  }

  const user = await em.findOne(User, where as any)
  if (!user) return NextResponse.json({ error: translate('auth.users.errors.notFound', 'User not found') }, { status: 404 })

  if (user.passwordHash) {
    return NextResponse.json({ error: translate('auth.users.errors.alreadyHasPassword', 'User already has a password') }, { status: 409 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: user.tenantId ? String(user.tenantId) : auth.tenantId ?? '',
      organizationId: user.organizationId ? String(user.organizationId) : null,
      organizationScope,
      userId: auth.sub ?? '',
    },
    input: {
      resourceKind: 'auth.user',
      resourceId: String(user.id),
      operation: 'custom',
    },
    legacyOperation: 'custom',
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  let base: string
  try {
    base = getSecurityEmailBaseUrl(req)
  } catch (error) {
    const mapped = mapSecurityEmailUrlError(error, {
      scope: 'auth.users.resend-invite',
      configMessage: 'Invitation email is not configured',
    })
    if (mapped) return NextResponse.json(mapped.body, { status: mapped.status })
    throw error
  }

  const rawToken = generateAuthToken()
  const tokenHash = hashAuthToken(rawToken)
  const { organizationId, tenantId } = user
  const invitation = await em.transactional(async (txEm) => {
    const currentUser = await findOneWithDecryption(txEm, User, where, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    if (!currentUser) return { status: 404 } as const
    if (currentUser.passwordHash) return { status: 409 } as const
    if (currentUser.organizationId !== organizationId || currentUser.tenantId !== tenantId) {
      return { status: 404 } as const
    }
    const now = new Date()
    const expiresAt = new Date(now.getTime() + INVITE_TOKEN_TTL_MS)
    await txEm.nativeUpdate(PasswordReset, { user: currentUser.id, usedAt: null }, { usedAt: now })
    const row = txEm.create(PasswordReset, { user: currentUser, token: tokenHash, expiresAt, createdAt: now })
    await txEm.persist(row).flush()
    return { status: 200, email: currentUser.email } as const
  })
  if (invitation.status === 404) return NextResponse.json({ error: translate('auth.users.errors.notFound', 'User not found') }, { status: 404 })
  if (invitation.status === 409) return NextResponse.json({ error: translate('auth.users.errors.alreadyHasPassword', 'User already has a password') }, { status: 409 })

  const inviteUrl = `${base}/reset/${rawToken}`

  const subject = translate('auth.email.invite.subject', 'You have been invited')
  const copy = {
    preview: translate('auth.email.invite.preview', 'Set up your account'),
    title: translate('auth.email.invite.title', 'You have been invited'),
    body: translate('auth.email.invite.body', 'An administrator has created an account for you. Click the link below to set your password. This link will expire in 48 hours.'),
    cta: translate('auth.email.invite.cta', 'Set up your password'),
    hint: translate('auth.email.invite.hint', 'If you did not expect this invitation, you can safely ignore this email.'),
  }

  let emailSent = true
  try {
    await sendStaffCredentialEmail(em, String(user.id), {
      to: invitation.email,
      subject,
      react: InviteUserEmail({ inviteUrl, copy }),
      tenantId: user.tenantId ? String(user.tenantId) : auth.tenantId ?? undefined,
      organizationId: user.organizationId ? String(user.organizationId) : null,
      delivery: 'sync',
    })
  } catch (err) {
    logger.error('Failed to send invitation email', { err })
    emailSent = false
  }

  await guardResult.runAfterSuccess()

  if (!emailSent) {
    return NextResponse.json({ ok: true, warning: 'invite_email_failed' })
  }

  return NextResponse.json({ ok: true })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Resend user invite',
  methods: {
    POST: {
      summary: 'Resend invitation email',
      description: 'Resends the invitation email to a user who has not yet set up their password. Generates a new 48-hour setup token and invalidates prior tokens.',
      requestBody: {
        contentType: 'application/json',
        schema: requestSchema,
      },
      responses: [
        { status: 200, description: 'Invite email sent', schema: responseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request origin', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'User not found', schema: errorSchema },
        { status: 409, description: 'User already has a password', schema: errorSchema },
        { status: 422, description: 'Validation error or unavailable selected organization', schema: validationErrorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: rateLimitErrorSchema },
        { status: 500, description: 'Invitation email origin is not configured', schema: errorSchema },
      ],
    },
  },
}
