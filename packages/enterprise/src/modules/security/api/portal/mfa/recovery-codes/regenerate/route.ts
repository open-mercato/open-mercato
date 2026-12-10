import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { portalMfaRegenerateRecoveryCodesRequestSchema } from '../../../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { securityApiError } from '../../../../i18n'
import { mapMfaError, readJsonRecord } from '../../../../mfa/_shared'
import {
  buildPortalCommandContext,
  enforcePortalReauth,
  listPortalActiveMethods,
  resolvePortalMfaCustomerContext,
} from '../../_shared'

const responseSchema = z.object({
  ok: z.literal(true),
  recoveryCodes: z.array(z.string()),
})

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request) {
  const context = await resolvePortalMfaCustomerContext(req, { mutation: true, requireManageFeature: true })
  if (context instanceof NextResponse) return context

  const parsed = portalMfaRegenerateRecoveryCodesRequestSchema.safeParse(await readJsonRecord(req))
  if (!parsed.success) return securityApiError(400, 'Invalid payload', { issues: parsed.error.issues })

  try {
    const reauthError = await enforcePortalReauth(context, parsed.data.reauth, req)
    if (reauthError) return reauthError

    const activeMethods = await listPortalActiveMethods(context)
    if (activeMethods.length === 0) {
      return securityApiError(409, 'At least one active MFA method is required to generate recovery codes.')
    }

    const commandBus = context.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('security.mfa.recovery_codes.regenerate', {
      input: {},
      ctx: buildPortalCommandContext(context, req),
    })
    return NextResponse.json(result)
  } catch (error) {
    return await mapMfaError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Portal recovery code routes',
  methods: {
    POST: {
      summary: 'Regenerate portal MFA recovery codes',
      description: 'Customer-authenticated. Requires portal.security.mfa.manage, at least one active MFA method, and `reauth`.',
      requestBody: {
        contentType: 'application/json',
        schema: portalMfaRegenerateRecoveryCodesRequestSchema,
      },
      responses: [{ status: 200, description: 'Recovery codes regenerated', schema: responseSchema }],
      errors: [
        { status: 400, description: 'Invalid payload', schema: securityErrorSchema },
        { status: 401, description: 'Customer authentication required', schema: securityErrorSchema },
        { status: 403, description: 'Cross-site request, missing feature, or re-authentication required/failed', schema: securityErrorSchema },
        { status: 404, description: 'Customer accounts module unavailable', schema: securityErrorSchema },
        { status: 409, description: 'No active MFA method enrolled', schema: securityErrorSchema },
        { status: 429, description: 'Too many requests or failed re-authentication attempts', schema: securityErrorSchema },
      ],
    },
  },
})
