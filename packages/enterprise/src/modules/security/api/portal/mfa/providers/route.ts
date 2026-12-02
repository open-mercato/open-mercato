import { NextResponse } from 'next/server'
import { z } from 'zod'
import { EnforcementAudience } from '../../../../data/constants'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { mapMfaError } from '../../../mfa/_shared'
import { resolvePortalMfaCustomerContext } from '../_shared'

const providersResponseSchema = z.object({
  providers: z.array(z.object({
    type: z.string(),
    label: z.string(),
    icon: z.string(),
    allowMultiple: z.boolean(),
    components: z.object({
      setup: z.string().optional(),
      list: z.string().optional(),
      details: z.string().optional(),
      challenge: z.string().optional(),
    }).optional(),
  })),
  policy: z.object({
    enforced: z.boolean(),
    allowedMethods: z.array(z.string()).nullable(),
    deadline: z.string().nullable(),
  }),
})

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: false, requireManageFeature: true })
  if (context instanceof NextResponse) return context

  try {
    const [providers, policy] = await Promise.all([
      context.mfaService.getAvailableProviders(context.tenantId, context.organizationId, EnforcementAudience.PORTAL),
      context.mfaEnforcementService.resolveEffectivePolicy(
        context.tenantId,
        context.organizationId,
        EnforcementAudience.PORTAL,
      ),
    ])
    const enforced = policy?.isEnforced === true
    return NextResponse.json({
      providers,
      policy: {
        enforced,
        allowedMethods: enforced && policy?.allowedMethods?.length ? policy.allowedMethods : null,
        deadline: enforced && policy?.enforcementDeadline ? new Date(policy.enforcementDeadline).toISOString() : null,
      },
    })
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA provider routes',
  methods: {
    GET: {
      summary: 'List MFA providers available to the signed-in customer user',
      description: 'Customer-authenticated. Requires the portal.security.mfa.manage customer feature. Returns the providers allowed for the portal audience and the effective portal enforcement policy.',
      responses: [{ status: 200, description: 'Available portal MFA providers and policy', schema: providersResponseSchema }],
      errors: [
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Missing portal.security.mfa.manage', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
      ],
    },
  },
})
