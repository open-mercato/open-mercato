import { NextResponse } from 'next/server'
import { z } from 'zod'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { mapMfaError } from '../../../mfa/_shared'
import { listPortalActiveMethods, resolvePortalMfaCustomerContext } from '../_shared'

const methodsResponseSchema = z.object({
  methods: z.array(z.object({
    id: z.string().uuid(),
    type: z.string(),
    label: z.string().nullable(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
  })),
  recoveryCodesRemaining: z.number().int().nonnegative(),
})

export const metadata = {
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: false, requireManageFeature: true })
  if (context instanceof NextResponse) return context

  try {
    const [methods, recoveryCodesRemaining] = await Promise.all([
      listPortalActiveMethods(context),
      context.mfaService.countRemainingRecoveryCodes(context.principal, context.tenantId),
    ])
    return NextResponse.json({
      methods: methods.map((method) => ({
        id: method.id,
        type: method.type,
        label: method.label ?? null,
        createdAt: method.createdAt.toISOString(),
        lastUsedAt: method.lastUsedAt ? method.lastUsedAt.toISOString() : null,
      })),
      recoveryCodesRemaining,
    })
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal MFA methods routes',
  methods: {
    GET: {
      summary: 'List the signed-in customer user MFA methods',
      description: 'Customer-authenticated. Requires the portal.security.mfa.manage customer feature.',
      responses: [{ status: 200, description: 'Customer user MFA methods', schema: methodsResponseSchema }],
      errors: [
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Missing portal.security.mfa.manage', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
      ],
    },
  },
})
