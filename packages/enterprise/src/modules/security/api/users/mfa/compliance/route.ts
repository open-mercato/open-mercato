import { NextResponse } from 'next/server'
import { z } from 'zod'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../openapi'
import { securityApiError } from '../../../i18n'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import {
  assertActorOwnsTenantScope,
  mapSecurityUsersError,
  resolveActorAllowedOrganizationIds,
  resolveSecurityUsersContext,
} from '../../_shared'
import type { MfaAdminAuthScope } from '../../../../services/MfaAdminService'

const querySchema = z.object({
  tenantId: z.string().uuid().optional(),
})

const complianceItemSchema = z.object({
  userId: z.string().uuid(),
  email: z.string().email(),
  enrolled: z.boolean(),
  methodCount: z.number().int().nonnegative(),
  compliant: z.boolean(),
  enforced: z.boolean().optional(),
  deadline: z.string().datetime().nullable().optional(),
  lastLoginAt: z.string().datetime().optional(),
})

const complianceListResponseSchema = z.object({
  items: z.array(complianceItemSchema),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['security.admin.manage'] },
}

export async function GET(req: Request) {
  const context = await resolveSecurityUsersContext(req, { requiredFeatures: ['security.admin.manage'] })
  if (context instanceof NextResponse) return context

  const url = new URL(req.url)
  const parsedQuery = querySchema.safeParse({
    tenantId: url.searchParams.get('tenantId') ?? undefined,
  })
  if (!parsedQuery.success) {
    return securityApiError(400, 'Invalid query parameters', { issues: parsedQuery.error.issues })
  }

  try {
    const tenantId = await assertActorOwnsTenantScope(context, parsedQuery.data.tenantId)
    if (!tenantId) {
      return securityApiError(400, 'Tenant context is required.')
    }
    const isSuperAdmin = await resolveIsSuperAdmin({ auth: context.auth, container: context.container })
    const scope: MfaAdminAuthScope = {
      tenantId: (context.auth.tenantId as string | null | undefined) ?? null,
      organizationId: context.organizationId ?? null,
      isSuperAdmin,
      allowedOrganizationIds: await resolveActorAllowedOrganizationIds(context, isSuperAdmin),
    }
    const items = await context.mfaAdminService.bulkComplianceCheck(tenantId, scope)
    return NextResponse.json({ items })
  } catch (error) {
    return await mapSecurityUsersError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Admin users MFA compliance routes',
  methods: {
    GET: {
      summary: 'List MFA compliance for tenant users',
      query: querySchema,
      responses: [
        { status: 200, description: 'MFA compliance list', schema: complianceListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query or missing tenant context', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Not authorized for the requested tenant scope', schema: securityErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: securityErrorSchema },
      ],
    },
  },
})
