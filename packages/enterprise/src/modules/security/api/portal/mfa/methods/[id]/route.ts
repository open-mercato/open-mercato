import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { EnforcementAudience } from '../../../../../data/constants'
import { portalMfaRemoveMethodRequestSchema } from '../../../../../data/validators'
import { filterMethodsByPolicy } from '../../../../../services/PortalMfaGate'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { securityApiError } from '../../../../i18n'
import { mapMfaError, readJsonRecord, readUuidParam } from '../../../../mfa/_shared'
import {
  PORTAL_MFA_LAST_METHOD_ENFORCED_MESSAGE,
  PORTAL_MFA_REAUTH_REQUIRED_MESSAGE,
  buildPortalCommandContext,
  enforcePortalReauth,
  listPortalActiveMethods,
  resolvePortalMfaCustomerContext,
} from '../../_shared'

const okResponseSchema = z.object({
  ok: z.literal(true),
})

const paramsSchema = z.object({
  id: z.string().uuid(),
})

export const metadata = {
  DELETE: { requireAuth: false },
}

export async function DELETE(req: Request, routeContext: { params: Promise<{ id: string }> }) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: true, requireManageFeature: true })
  if (context instanceof NextResponse) return context

  const params = await routeContext.params
  const methodId = readUuidParam(params.id)
  if (!methodId) return securityApiError(400, 'Invalid method id.')

  const body = await readJsonRecord(req)
  if (body.reauth === undefined) return securityApiError(403, PORTAL_MFA_REAUTH_REQUIRED_MESSAGE)
  const parsed = portalMfaRemoveMethodRequestSchema.safeParse(body)
  if (!parsed.success) return securityApiError(400, 'Invalid payload', { issues: parsed.error.issues })

  try {
    const methods = await listPortalActiveMethods(context)
    if (!methods.some((method) => method.id === methodId)) {
      return securityApiError(404, 'MFA method not found')
    }

    const reauthError = await enforcePortalReauth(context, parsed.data.reauth, req)
    if (reauthError) return reauthError

    const policy = await context.mfaEnforcementService.resolveEffectivePolicy(
      context.tenantId,
      context.organizationId,
      EnforcementAudience.PORTAL,
    )
    if (policy?.isEnforced) {
      const remaining = filterMethodsByPolicy(methods.filter((method) => method.id !== methodId), policy)
      if (remaining.length === 0) return securityApiError(409, PORTAL_MFA_LAST_METHOD_ENFORCED_MESSAGE)
    }

    const commandBus = context.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('security.mfa.method.remove', {
      input: { id: methodId },
      ctx: buildPortalCommandContext(context, req),
    })
    return NextResponse.json(result)
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA method mutation routes',
  methods: {
    DELETE: {
      summary: 'Remove a portal MFA method',
      description: 'Customer-authenticated. Requires portal.security.mfa.manage and `reauth` (`{ currentPassword }` or `{ methodType: "totp", payload: { code } }`). Returns 409 when removing the last method while the portal policy is enforced.',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaRemoveMethodRequestSchema,
      },
      responses: [{ status: 200, description: 'MFA method removed', schema: okResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid method id', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Cross-site request, missing feature, or re-authentication required/failed', schema: securityErrorSchema },
        { status: 404, description: 'Method not found or customer accounts module unavailable', schema: securityErrorSchema },
        { status: 409, description: 'Last method cannot be removed while portal MFA is enforced', schema: securityErrorSchema },
        { status: 429, description: 'Too many requests or failed re-authentication attempts', schema: securityErrorSchema },
      ],
    },
  },
})
