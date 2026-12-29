import { NextResponse } from 'next/server'
import { z } from 'zod'
import { EnforcementAudience } from '../../../data/entities'
import type { MfaProviderRegistry } from '../../../lib/mfa-provider-registry'
import { resolveMfaProviderAudiences } from '../../../lib/mfa-provider-interface'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { securityApiError } from '../../i18n'
import { mapEnforcementError, resolveEnforcementContext } from '../_shared'
import { assertEnforcementAudienceAccess } from '../_access'

const methodsQuerySchema = z.object({
  audience: z.nativeEnum(EnforcementAudience).default(EnforcementAudience.BACKOFFICE),
})

const methodsResponseSchema = z.object({
  audience: z.nativeEnum(EnforcementAudience),
  methods: z.array(z.object({
    type: z.string(),
    label: z.string(),
    audiences: z.array(z.nativeEnum(EnforcementAudience)),
  })),
})

export const metadata = {
  GET: { requireAuth: true },
}

export async function GET(req: Request) {
  const context = await resolveEnforcementContext(req)
  if (context instanceof NextResponse) return context

  const url = new URL(req.url)
  const parsedQuery = methodsQuerySchema.safeParse({
    audience: url.searchParams.get('audience') ?? undefined,
  })
  if (!parsedQuery.success) {
    return securityApiError(400, 'Invalid query parameters', { issues: parsedQuery.error.issues })
  }

  try {
    await assertEnforcementAudienceAccess(context, parsedQuery.data.audience)
    const registry = context.container.resolve<MfaProviderRegistry>('mfaProviderRegistry')
    const methods = registry.listForAudience(parsedQuery.data.audience).map((provider) => ({
      type: provider.type,
      label: provider.label,
      audiences: resolveMfaProviderAudiences(provider),
    }))
    return NextResponse.json({ audience: parsedQuery.data.audience, methods })
  } catch (error) {
    return await mapEnforcementError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Enforcement allowed-method options',
  methods: {
    GET: {
      summary: 'List MFA methods that an enforcement policy of the given audience may allow',
      query: methodsQuerySchema,
      responses: [
        { status: 200, description: 'Allowed-method options', schema: methodsResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Missing the feature required for the requested audience', schema: securityErrorSchema },
      ],
    },
  },
})
