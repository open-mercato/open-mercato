import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../../openapi'
import { securityApiError } from '../../../../../i18n'
import { portalMfaAdminResetSchema } from '../../../../../../data/validators'
import { requireSudo } from '../../../../../../lib/sudo-middleware'
import { mapSecurityUsersError, resolveSecurityUsersContext } from '../../../../../users/_shared'

const PORTAL_MFA_RESET_SUDO_TARGET = 'security.admin.portal_mfa.reset'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const okResponseSchema = z.object({
  ok: z.literal(true),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['security.portal_mfa.reset'] },
}

export async function POST(req: Request, routeContext: { params: Promise<{ id: string }> }) {
  const context = await resolveSecurityUsersContext(req, { requiredFeatures: ['security.portal_mfa.reset'] })
  if (context instanceof NextResponse) return context

  const parsedParams = paramsSchema.safeParse(await routeContext.params)
  if (!parsedParams.success) {
    return securityApiError(400, 'Invalid user id.', { issues: parsedParams.error.issues })
  }

  let rawBody: unknown
  try {
    rawBody = await req.json()
  } catch {
    rawBody = {}
  }

  const parsedBody = portalMfaAdminResetSchema.safeParse(rawBody)
  if (!parsedBody.success) {
    return securityApiError(400, 'Invalid payload', { issues: parsedBody.error.issues })
  }

  try {
    await requireSudo(req, PORTAL_MFA_RESET_SUDO_TARGET)
    const commandBus = context.container.resolve<CommandBus>('commandBus')
    await commandBus.execute('security.admin.portal_mfa.reset', {
      input: {
        customerUserId: parsedParams.data.id,
        reason: parsedBody.data.reason,
      },
      ctx: context.commandContext,
    })
    return NextResponse.json({ ok: true })
  } catch (error) {
    return await mapSecurityUsersError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Admin customer user MFA reset routes',
  methods: {
    POST: {
      summary: 'Reset portal MFA for a customer user',
      description: 'Removes every portal MFA method and recovery code of the customer user, invalidates open challenges and signs the user out of all portal sessions. Requires a sudo token for security.admin.portal_mfa.reset; the sudo check runs before the customer user is looked up, and the command enforces the tenant and the actor\'s organization scope (404 outside it).',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaAdminResetSchema,
      },
      responses: [
        { status: 200, description: 'Customer user MFA reset completed', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid input', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Missing feature or sudo required', schema: securityErrorSchema },
        { status: 404, description: 'Customer user not found or portal MFA unavailable', schema: securityErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: securityErrorSchema },
      ],
    },
  },
})
