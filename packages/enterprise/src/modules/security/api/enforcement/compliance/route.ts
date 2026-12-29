import { NextResponse } from 'next/server'
import { z } from 'zod'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { EnforcementAudience, EnforcementScope } from '../../../data/entities'
import type { CustomerComplianceUserSource } from '../../../services/MfaEnforcementService'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { securityApiError } from '../../i18n'
import {
  assertActorOwnsEnforcementScope,
  mapEnforcementError,
  resolveActorContext,
  resolveEnforcementContext,
} from '../_shared'
import { assertEnforcementAudienceAccess } from '../_access'

const complianceQuerySchema = z.object({
  scope: z.nativeEnum(EnforcementScope).default(EnforcementScope.PLATFORM),
  scopeId: z.string().optional(),
  audience: z.nativeEnum(EnforcementAudience).default(EnforcementAudience.BACKOFFICE),
})

const complianceResponseSchema = z.object({
  audience: z.literal(EnforcementAudience.PORTAL).optional(),
  scope: z.nativeEnum(EnforcementScope),
  scopeId: z.string().nullable(),
  total: z.number().int().nonnegative(),
  enrolled: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  overdue: z.number().int().nonnegative(),
})

export const metadata = {
  GET: { requireAuth: true },
}

export async function GET(req: Request) {
  const context = await resolveEnforcementContext(req)
  if (context instanceof NextResponse) return context

  const url = new URL(req.url)
  const parsedQuery = complianceQuerySchema.safeParse({
    scope: url.searchParams.get('scope') ?? undefined,
    scopeId: url.searchParams.get('scopeId') ?? undefined,
    audience: url.searchParams.get('audience') ?? undefined,
  })
  if (!parsedQuery.success) {
    return securityApiError(400, 'Invalid query parameters', { issues: parsedQuery.error.issues })
  }

  try {
    await assertEnforcementAudienceAccess(context, parsedQuery.data.audience)
    await assertActorOwnsEnforcementScope(
      context,
      parsedQuery.data.scope,
      parsedQuery.data.scopeId,
      parsedQuery.data.audience,
    )
    const actor = await resolveActorContext(context)
    if (parsedQuery.data.audience === EnforcementAudience.PORTAL) {
      const portalReport = await context.enforcementService.getPortalComplianceReport(
        parsedQuery.data.scope,
        parsedQuery.data.scopeId,
        tryResolve<CustomerComplianceUserSource>(context.container, 'customerMfaPrincipalResolver') ?? null,
        actor,
      )
      return NextResponse.json({
        audience: EnforcementAudience.PORTAL,
        scope: parsedQuery.data.scope,
        scopeId: parsedQuery.data.scopeId ?? null,
        ...portalReport,
      })
    }
    const report = await context.enforcementService.getComplianceReport(
      parsedQuery.data.scope,
      parsedQuery.data.scopeId,
      actor,
    )
    return NextResponse.json({
      scope: parsedQuery.data.scope,
      scopeId: parsedQuery.data.scopeId ?? null,
      ...report,
    })
  } catch (error) {
    return await mapEnforcementError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Enforcement compliance routes',
  methods: {
    GET: {
      summary: 'Get compliance summary for enforcement scope',
      query: complianceQuerySchema,
      responses: [
        { status: 200, description: 'Compliance summary', schema: complianceResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Not authorized for the requested scope or audience', schema: securityErrorSchema },
      ],
    },
  },
})
