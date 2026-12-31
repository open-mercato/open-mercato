import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { changePasswordSchema } from '../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { localizeSecurityApiBody } from '../../i18n'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { currentPasswordRateLimit } from '@open-mercato/shared/lib/auth/currentPasswordRateLimit'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { resolveProfileOrganizationScope, type ResolvedProfileOrganizationScope } from '../_shared'

const logger = createLogger('security').child({ component: 'profile-password' })

const changePasswordResponseSchema = z.object({
  ok: z.literal(true),
})

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

function buildCommandContext(
  container: RequestContainer,
  resolvedScope: ResolvedProfileOrganizationScope,
  req: Request,
): CommandRuntimeContext {
  const organizationIds = resolvedScope.organizationId
    ? [resolvedScope.organizationId]
    : (resolvedScope.organizationScope.filterIds ?? null)
  return {
    container,
    auth: resolvedScope.scopedAuth,
    organizationScope: resolvedScope.organizationScope,
    selectedOrganizationId: resolvedScope.organizationId,
    organizationIds,
    request: req,
  }
}

export const metadata = {
  PUT: { requireAuth: true, requireFeatures: ['security.profile.password'] },
}

export async function PUT(req: Request) {
  const { translate } = await resolveTranslations()
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return NextResponse.json(
      { error: translate('api.errors.unauthorized', 'Unauthorized') },
      { status: 401 },
    )
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    body = {}
  }

  const parsed = changePasswordSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      await localizeSecurityApiBody({
        error: translate('api.errors.invalidPayload', 'Invalid payload.'),
        issues: parsed.error.issues,
      }),
      { status: 400 },
    )
  }

  try {
    const container = await createRequestContainer()
    const resolvedScope = await resolveProfileOrganizationScope(container, auth, req)
    const passwordLimit = currentPasswordRateLimit(container, 'staff', auth, translate)
    const blocked = await passwordLimit.check()
    if (blocked) return blocked

    const commandBus = container.resolve<CommandBus>('commandBus')
    await commandBus.execute('security.password.change', {
      input: parsed.data,
      ctx: buildCommandContext(container, resolvedScope, req),
    })
    await passwordLimit.reset()
    return NextResponse.json({ ok: true })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(await localizeSecurityApiBody(error.body), {
        status: error.status,
        ...(error.headers ? { headers: error.headers } : {}),
      })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('Profile password update failed', { err: error })
    return NextResponse.json(
      { error: translate('security.profile.password.form.errors.save', 'Failed to update password.') },
      { status: 400 },
    )
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Security password routes',
  methods: {
    PUT: {
      summary: 'Change current user password',
      description: 'Changes password for the authenticated user and requires the current password.',
      requestBody: {
        contentType: 'application/json',
        schema: changePasswordSchema,
      },
      responses: [
        { status: 200, description: 'Password updated', schema: changePasswordResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload or password validation error', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Forbidden', schema: securityErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: securityErrorSchema },
        { status: 429, description: 'Current password verification rate limit exceeded', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiter unavailable', schema: securityErrorSchema },
      ],
    },
  },
})
