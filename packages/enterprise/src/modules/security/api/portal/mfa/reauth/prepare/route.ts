import { NextResponse } from 'next/server'
import { z } from 'zod'
import { mapMfaError } from '../../../../mfa/_shared'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { preparePortalPasskeyReauth, resolvePortalMfaCustomerContext } from '../../_shared'

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request) {
  const context = await resolvePortalMfaCustomerContext(req, {
    mutation: true,
    requireManageFeature: true,
    allowGraceEnrollment: true,
  })
  if (context instanceof NextResponse) return context

  try {
    return await preparePortalPasskeyReauth(context, req)
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Prepare portal MFA passkey re-authentication',
  methods: {
    POST: {
      summary: 'Start a session-bound passkey assertion',
      responses: [{
        status: 200,
        description: 'Passkey options and a short-lived challenge token',
        schema: z.object({ challengeToken: z.string(), clientData: z.record(z.string(), z.unknown()) }),
      }],
      errors: [
        { status: 400, description: 'No usable MFA methods', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Passkey re-authentication unavailable', schema: securityErrorSchema },
        { status: 404, description: 'Passkey or customer accounts unavailable', schema: securityErrorSchema },
        { status: 429, description: 'Too many failed attempts', schema: securityErrorSchema },
      ],
    },
  },
})
