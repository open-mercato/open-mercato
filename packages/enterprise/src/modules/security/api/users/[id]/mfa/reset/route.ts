<<<<<<< HEAD
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  assertActorCanManageUserTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
>>>>>>> 6a7689bd4b (fix(security): prevent lower-privileged roles from resetting MFA of stronger users (#14607))
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { buildSecurityOpenApi, securityErrorSchema } from '../../../../openapi'
import { securityApiError } from '../../../../i18n'
import {
  assertActorCanAccessSecurityUserTarget,
  mapSecurityUsersError,
  resolveSecurityUsersContext,
} from '../../../_shared'
import { requireSudo } from '../../../../../lib/sudo-middleware'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const bodySchema = z.object({
  reason: z.string().min(1),
})

const okResponseSchema = z.object({
  ok: z.literal(true),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['security.admin.manage'] },
}

export async function POST(req: Request, routeContext: { params: Promise<{ id: string }> }) {
  const context = await resolveSecurityUsersContext(req)
  if (context instanceof NextResponse) return context

  const parsedParams = paramsSchema.safeParse(await routeContext.params)
  if (!parsedParams.success) {
    return securityApiError(400, 'Invalid user id.', { issues: parsedParams.error.issues })
  }

  let rawBody: unknown
  try {
    rawBody = await req.json()
  } catch {
    rawBody = {}
  }

  const parsedBody = bodySchema.safeParse(rawBody)
  if (!parsedBody.success) {
    return securityApiError(400, 'Invalid payload', { issues: parsedBody.error.issues })
  }

  try {
    await assertActorCanAccessSecurityUserTarget(context, parsedParams.data.id)
<<<<<<< HEAD
=======
    const em = context.container.resolve<EntityManager>('em')
    const rbacService = context.container.resolve<RbacService>('rbacService')
    await assertActorCanModifySuperAdminUserTarget({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: context.auth.sub,
      tenantId: context.auth.tenantId ?? null,
      organizationId: context.auth.orgId ?? null,
      targetUserId: parsedParams.data.id,
    })
    await assertActorCanManageUserTarget({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: context.auth.sub,
      targetUserId: parsedParams.data.id,
    })
>>>>>>> 6a7689bd4b (fix(security): prevent lower-privileged roles from resetting MFA of stronger users (#14607))
    await requireSudo(req, 'security.admin.mfa.reset')
    const commandBus = context.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('security.admin.mfa.reset', {
      input: {
        userId: parsedParams.data.id,
        reason: parsedBody.data.reason,
      },
      ctx: context.commandContext,
    })
    return NextResponse.json(result)
  } catch (error) {
    return await mapSecurityUsersError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Admin user MFA reset routes',
  methods: {
    POST: {
      summary: 'Reset MFA for user',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: bodySchema,
      },
      responses: [
        { status: 200, description: 'MFA reset completed', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid input', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Forbidden or sudo required', schema: securityErrorSchema },
        { status: 404, description: 'User not found', schema: securityErrorSchema },
      ],
    },
  },
})
