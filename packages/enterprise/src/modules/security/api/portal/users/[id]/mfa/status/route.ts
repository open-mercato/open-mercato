import { NextResponse } from 'next/server'
import { z } from 'zod'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../../openapi'
import { securityApiError } from '../../../../../i18n'
import { PrincipalType } from '../../../../../../data/constants'
import type { MfaPrincipal } from '../../../../../../lib/mfa-principal'
import type { MfaEnforcementService } from '../../../../../../services/MfaEnforcementService'
import type { MfaService } from '../../../../../../services/MfaService'
import { mapSecurityUsersError, resolveSecurityUsersContext } from '../../../../../users/_shared'
import { resolvePortalUserTarget } from '../../../_shared'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const methodSchema = z.object({
  type: z.string(),
  label: z.string().nullable(),
  lastUsedAt: z.string().datetime().nullable(),
})

const statusResponseSchema = z.object({
  enrolled: z.boolean(),
  methods: z.array(methodSchema),
  recoveryCodesRemaining: z.number().int().nonnegative(),
  enforced: z.boolean(),
  compliant: z.boolean(),
  deadline: z.string().datetime().nullable(),
})

type PortalUserMfaStatusResponse = z.infer<typeof statusResponseSchema>

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['security.portal_mfa.reset'] },
}

export async function GET(req: Request, routeContext: { params: Promise<{ id: string }> }) {
  const context = await resolveSecurityUsersContext(req, { requiredFeatures: ['security.portal_mfa.reset'] })
  if (context instanceof NextResponse) return context

  const parsedParams = paramsSchema.safeParse(await routeContext.params)
  if (!parsedParams.success) {
    return securityApiError(400, 'Invalid user id.', { issues: parsedParams.error.issues })
  }

  try {
    const target = await resolvePortalUserTarget(context, parsedParams.data.id)
    const principal: MfaPrincipal = { type: PrincipalType.CUSTOMER_USER, id: target.customerUser.id }
    const mfaService = context.container.resolve<MfaService>('mfaService')
    const mfaEnforcementService = context.container.resolve<MfaEnforcementService>('mfaEnforcementService')
    const [methods, recoveryCodesRemaining, compliance] = await Promise.all([
      mfaService.getUserMethods(principal),
      mfaService.countRemainingRecoveryCodes(principal, target.tenantId),
      mfaEnforcementService.checkPrincipalCompliance(principal, {
        tenantId: target.tenantId,
        organizationId: target.organizationId,
      }),
    ])
    const tenantMethods = methods.filter((method) => method.tenantId === target.tenantId)
    const body: PortalUserMfaStatusResponse = {
      enrolled: tenantMethods.length > 0,
      methods: tenantMethods.map((method) => ({
        type: method.type,
        label: method.label ?? null,
        lastUsedAt: method.lastUsedAt ? new Date(method.lastUsedAt).toISOString() : null,
      })),
      recoveryCodesRemaining,
      enforced: compliance.enforced,
      compliant: compliance.compliant,
      deadline: compliance.deadline ? new Date(compliance.deadline).toISOString() : null,
    }
    return NextResponse.json(body)
  } catch (error) {
    return await mapSecurityUsersError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Admin customer user MFA status routes',
  methods: {
    GET: {
      summary: 'Get MFA status for a customer (portal) user',
      description: 'Returns the enrolled portal MFA methods, remaining recovery codes and portal enforcement compliance of a customer user in the caller tenant and organization scope.',
      pathParams: paramsSchema,
      responses: [
        { status: 200, description: 'Customer user MFA status', schema: statusResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid user id', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Missing security.portal_mfa.reset feature', schema: securityErrorSchema },
        { status: 404, description: 'Customer user not found or portal MFA unavailable', schema: securityErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: securityErrorSchema },
      ],
    },
  },
})
