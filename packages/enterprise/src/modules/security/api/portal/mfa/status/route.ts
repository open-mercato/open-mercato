import { NextResponse } from 'next/server'
import { z } from 'zod'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { mapMfaError } from '../../../mfa/_shared'
import {
  PORTAL_MFA_MANAGE_FEATURE,
  listPortalActiveMethods,
  resolvePortalMfaCustomerContext,
} from '../_shared'

const statusResponseSchema = z.object({
  enrolled: z.boolean(),
  enforced: z.boolean(),
  deadline: z.string().nullable(),
  compliant: z.boolean(),
  canManage: z.boolean(),
})

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: false, requireManageFeature: false })
  if (context instanceof NextResponse) return context

  try {
    const rbacService = context.resolver.getRbacService()
    const [methods, compliance, canManage] = await Promise.all([
      listPortalActiveMethods(context),
      context.mfaEnforcementService.checkPrincipalCompliance(context.principal, {
        tenantId: context.tenantId,
        organizationId: context.organizationId,
      }),
      rbacService
        ? rbacService.userHasAllFeatures(
            context.auth.sub,
            [PORTAL_MFA_MANAGE_FEATURE],
            { tenantId: context.tenantId, organizationId: context.organizationId },
          )
        : Promise.resolve(false),
    ])
    return NextResponse.json({
      enrolled: methods.length > 0,
      enforced: compliance.enforced,
      deadline: compliance.deadline ? new Date(compliance.deadline).toISOString() : null,
      compliant: compliance.compliant,
      canManage,
    })
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA status routes',
  methods: {
    GET: {
      summary: 'Get the signed-in customer user MFA enrolment and enforcement status',
      description: 'Customer-authenticated. Drives the portal enrolment grace notice.',
      responses: [{ status: 200, description: 'Customer user MFA status', schema: statusResponseSchema }],
      errors: [
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
      ],
    },
  },
})
