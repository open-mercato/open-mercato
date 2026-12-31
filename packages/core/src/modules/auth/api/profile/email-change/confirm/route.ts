import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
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
import { isCrossSiteBrowserRequest } from '@open-mercato/shared/lib/url'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { withTenantHintPath } from '@open-mercato/core/modules/auth/lib/tenantHint'
import { confirmEmailChangeSchema } from '@open-mercato/core/modules/auth/data/validators'
import {
  EMAIL_CHANGE_TOKEN_PROOF,
  doesSessionMatchEmailChange,
  findUsableEmailChangeRequestByToken,
  notifyPreviousEmailChanged,
  type EmailChangeTokenProof,
} from '@open-mercato/core/modules/auth/lib/profileEmailChange'
import type { User } from '@open-mercato/core/modules/auth/data/entities'

const logger = createLogger('auth').child({ component: 'profile-email-change-confirm' })

const emailChangeConfirmRateLimitConfig = readEndpointRateLimitConfig('EMAIL_CHANGE_CONFIRM', {
  points: 5,
  duration: 300,
  keyPrefix: 'email-change-confirm',
})

async function readTokenFromRequest(req: Request): Promise<string> {
  const contentType = req.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null)
    const raw = form?.get('token')
    return typeof raw === 'string' ? raw : ''
  }
  const body = await readJsonSafe<{ token?: unknown }>(req, {})
  return typeof body?.token === 'string' ? body.token : ''
}

function clearAuthCookies(res: NextResponse): void {
  const clearOptions = buildClearSessionCookieOptions()
  for (const cookie of [getStaffAuthCookieName(), getStaffSessionCookieName()]) {
    res.cookies.set(cookie, '', clearOptions)
  }
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  if (isCrossSiteBrowserRequest(req)) {
    return NextResponse.json(
      { ok: false, error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: emailChangeConfirmRateLimitConfig,
  })
  if (rateLimitError) return rateLimitError

  const invalidTokenMessage = translate(
    'auth.confirmEmailChange.errors.invalidOrExpired',
    'Invalid or expired confirmation link.',
  )

  const rawToken = await readTokenFromRequest(req)
  const parsed = confirmEmailChangeSchema.safeParse({ token: rawToken })
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: invalidTokenMessage }, { status: 400 })
  }

  const callerAuth = await getAuthFromRequest(req)
  if (callerAuth?.isApiKey) {
    return NextResponse.json(
      { ok: false, error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  try {
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    const resolved = await findUsableEmailChangeRequestByToken(em, parsed.data.token)
    if (!resolved) {
      return NextResponse.json({ ok: false, error: invalidTokenMessage }, { status: 400 })
    }

    if (!doesSessionMatchEmailChange(callerAuth, resolved)) {
      return NextResponse.json({ ok: false, error: invalidTokenMessage }, { status: 400 })
    }

    const selfAuth = {
      sub: resolved.userId,
      tenantId: resolved.tenantId,
      orgId: resolved.organizationId,
      actorTenantId: resolved.tenantId,
      actorOrgId: resolved.organizationId,
      email: resolved.previousEmail,
      roles: [] as string[],
      isApiKey: false,
    }

    const ctx: CommandRuntimeContext & { [EMAIL_CHANGE_TOKEN_PROOF]?: EmailChangeTokenProof } = {
      container,
      auth: selfAuth,
      organizationScope: null,
      selectedOrganizationId: resolved.organizationId,
      organizationIds: resolved.organizationId ? [resolved.organizationId] : null,
      request: req,
      [EMAIL_CHANGE_TOKEN_PROOF]: {
        requestId: String(resolved.request.id),
        userId: resolved.userId,
        tokenHash: resolved.tokenHash,
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
        newEmail: resolved.newEmail,
        previousEmailHash: resolved.request.previousEmailHash ?? null,
      },
    }

    const commandBus = container.resolve<CommandBus>('commandBus')
    await commandBus.execute<{ id: string; email: string }, User>(
      'auth.users.update',
      {
        input: {
          id: resolved.userId,
          email: resolved.newEmail,
        },
        ctx,
      },
    )

    await notifyPreviousEmailChanged(
      em,
      {
        id: resolved.userId,
        email: resolved.previousEmail,
        tenantId: resolved.tenantId,
        organizationId: resolved.organizationId,
      },
      translate,
    )

    const redirect = withTenantHintPath('/login', resolved.tenantId)
    const res = NextResponse.json({
      ok: true,
      email: resolved.newEmail,
      redirect,
    })
    clearAuthCookies(res)
    return res
  } catch (err) {
    if (isEncryptionUnavailableError(err)) throw err
    if (isCrudHttpError(err)) {
      return NextResponse.json({ ok: false, ...err.body }, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json({ ok: false, ...interceptorRejection.body }, { status: interceptorRejection.status })
    }
    logger.error('Profile email change confirmation failed', { err })
    reportTelemetryError(err, { module: 'auth', code: 'auth.profile_email_change_confirm_failed' })
    return NextResponse.json(
      { ok: false, error: translate('auth.confirmEmailChange.errors.failed', 'Unable to confirm email change.') },
      { status: 400 },
    )
  }
}

export const metadata = {
  POST: { requireAuth: false },
}

const confirmResponseSchema = z.object({
  ok: z.literal(true),
  email: z.string().email(),
  redirect: z.string(),
})

const confirmErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Authentication & Accounts',
  summary: 'Confirm a pending staff email change',
  methods: {
    POST: {
      summary: 'Apply a pending sign-in email change',
      description: 'Validates and atomically consumes a single-use email-change token inside a transaction, re-checks user eligibility, scope, per-tenant uniqueness, and SSO domain rules via `auth.users.update`, revokes all existing sessions and cookies, notifies the previous address, and returns the sign-in redirect path. Explicit POST prevents mail-scanner GET prefetch from confirming changes.',
      requestBody: {
        contentType: 'application/json',
        schema: confirmEmailChangeSchema,
      },
      responses: [
        { status: 200, description: 'Email change confirmed and sessions signed out', schema: confirmResponseSchema },
        { status: 400, description: 'Invalid, expired, used, or conflicting token', schema: confirmErrorSchema },
        { status: 403, description: 'Cross-site request, API key, or SSO-managed domain rejected', schema: confirmErrorSchema },
      ],
      errors: [
        { status: 429, description: 'Too many confirmation attempts', schema: rateLimitErrorSchema },
      ],
    },
  },
}
