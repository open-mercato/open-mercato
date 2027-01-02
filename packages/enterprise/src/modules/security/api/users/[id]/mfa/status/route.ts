import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { assertActorCanModifySuperAdminUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { securityApiError } from '../../../../i18n'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import {
  assertActorCanAccessSecurityUserTarget,
  mapSecurityUsersError,
  resolveSecurityUsersContext,
} from '../../../_shared'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const methodSchema = z.object({
  type: z.string(),
  label: z.string().optional(),
  lastUsed: z.string().datetime().optional(),
})

const statusResponseSchema = z.object({
  enrolled: z.boolean(),
  methods: z.array(methodSchema),
  recoveryCodesRemaining: z.number().int().nonnegative(),
  compliant: z.boolean(),
  enforced: z.boolean().optional(),
  deadline: z.string().datetime().nullable().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['security.admin.manage'] },
}

export async function GET(req: Request, routeContext: { params: Promise<{ id: string }> }) {
  const context = await resolveSecurityUsersContext(req, { requiredFeatures: ['security.admin.manage'] })
  if (context instanceof NextResponse) return context

  const parsedParams = paramsSchema.safeParse(await routeContext.params)
  if (!parsedParams.success) {
    return securityApiError(400, 'Invalid user id.', { issues: parsedParams.error.issues })
  }

  try {
    await assertActorCanAccessSecurityUserTarget(context, parsedParams.data.id)
    await assertActorCanModifySuperAdminUserTarget({
      em: context.container.resolve<EntityManager>('em'),
      rbacService: context.container.resolve<RbacService>('rbacService'),
      requireBoundRbac: true,
      actorUserId: context.auth.sub,
      tenantId: context.auth.tenantId ?? null,
      organizationId: context.organizationId ?? null,
      targetUserId: parsedParams.data.id,
    })
    const isSuperAdmin = await resolveIsSuperAdmin({ auth: context.auth, container: context.container })
    const status = await context.mfaAdminService.getUserMfaStatus(parsedParams.data.id, {
      tenantId: context.auth.tenantId ?? null,
      isSuperAdmin,
    })
    return NextResponse.json({
      ...status,
      methods: status.methods.map((method) => ({
        ...method,
        ...(method.lastUsed ? { lastUsed: method.lastUsed.toISOString() } : {}),
      })),
    })
  } catch (error) {
    return await mapSecurityUsersError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Admin user MFA status routes',
  methods: {
    GET: {
      summary: 'Get MFA status for user',
      pathParams: paramsSchema,
      responses: [
        { status: 200, description: 'MFA status', schema: statusResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid user id', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Not authorized to access this user', schema: securityErrorSchema },
        { status: 404, description: 'User not found', schema: securityErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: securityErrorSchema },
      ],
    },
  },
})
