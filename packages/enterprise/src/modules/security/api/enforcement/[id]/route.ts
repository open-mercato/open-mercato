import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { ENFORCEMENT_AUDIENCE_IMMUTABLE_MESSAGE, updateEnforcementPolicySchema } from '../../../data/validators'
import { EnforcementAudience, EnforcementScope } from '../../../data/entities'
import type { MfaEnforcementPolicy } from '../../../data/entities'
import type { UpdateEnforcementPolicyInput } from '../../../data/validators'
import { buildSecurityOpenApi, securityErrorSchema } from '../../openapi'
import { securityApiError } from '../../i18n'
import {
  assertActorOwnsEnforcementScope,
  mapEnforcementError,
  resolveEnforcementContext,
  type EnforcementRequestContext,
} from '../_shared'
import {
  canAccessEnforcementAudience,
  resolveEnforcementAudienceAccess,
} from '../_access'
import {
  findUnsupportedEnforcementAllowedMethods,
  buildUnsupportedAllowedMethodsError,
  normalizeEnforcementAllowedMethods,
  tryResolveMfaProviderRegistry,
} from '../../../lib/enforcement-allowed-methods'

const paramsSchema = z.object({
  id: z.string().uuid(),
})

function scopeIdFromPolicy(policy: {
  scope: EnforcementScope
  tenantId?: string | null
  organizationId?: string | null
}): string | null {
  if (policy.scope === EnforcementScope.TENANT) {
    return policy.tenantId ?? null
  }
  if (policy.scope === EnforcementScope.ORGANISATION) {
    if (!policy.tenantId || !policy.organizationId) return null
    return `${policy.tenantId}:${policy.organizationId}`
  }
  return null
}

async function assertActorOwnsRequestedPolicyScope(
  context: EnforcementRequestContext,
  current: MfaEnforcementPolicy,
  data: UpdateEnforcementPolicyInput,
  audience: EnforcementAudience,
): Promise<void> {
  const scope = data.scope ?? current.scope
  const tenantId = data.tenantId ?? current.tenantId ?? null
  const organizationId = data.organizationId ?? current.organizationId ?? null
  await assertActorOwnsEnforcementScope(context, scope, scopeIdFromPolicy({ scope, tenantId, organizationId }), audience)
}

const okResponseSchema = z.object({
  ok: z.literal(true),
})

export const metadata = {
  PUT: { requireAuth: true },
  DELETE: { requireAuth: true },
}

export async function PUT(req: Request, context: { params: Promise<{ id: string }> }) {
  const requestContext = await resolveEnforcementContext(req)
  if (requestContext instanceof NextResponse) return requestContext

  const params = paramsSchema.safeParse(await context.params)
  if (!params.success) {
    return securityApiError(400, 'Invalid policy id.', { issues: params.error.issues })
  }

  let rawBody: unknown
  try {
    rawBody = await req.json()
  } catch {
    rawBody = {}
  }

  const parsedBody = updateEnforcementPolicySchema.safeParse(rawBody)
  if (!parsedBody.success) {
    return securityApiError(400, 'Invalid payload', { issues: parsedBody.error.issues })
  }

  try {
    const access = await resolveEnforcementAudienceAccess(requestContext)
    if (!access.backoffice && !access.portal) {
      return securityApiError(403, 'Forbidden')
    }
    const policy = await requestContext.enforcementService.getPolicyById(params.data.id)
    if (!policy) {
      return securityApiError(404, 'Enforcement policy not found')
    }
    const policyAudience = policy.audience ?? EnforcementAudience.BACKOFFICE
    if (!canAccessEnforcementAudience(access, policyAudience)) {
      return securityApiError(403, 'Forbidden')
    }
    if (parsedBody.data.audience !== undefined && parsedBody.data.audience !== policyAudience) {
      return securityApiError(400, ENFORCEMENT_AUDIENCE_IMMUTABLE_MESSAGE)
    }
    await assertActorOwnsEnforcementScope(requestContext, policy.scope, scopeIdFromPolicy(policy), policyAudience)
    await assertActorOwnsRequestedPolicyScope(requestContext, policy, parsedBody.data, policyAudience)

    if (parsedBody.data.allowedMethods !== undefined) {
      const unsupportedMethods = findUnsupportedEnforcementAllowedMethods(
        policyAudience,
        parsedBody.data.allowedMethods,
        tryResolveMfaProviderRegistry(requestContext.container),
      )
      if (unsupportedMethods.length > 0) {
        return securityApiError(400, buildUnsupportedAllowedMethodsError(policyAudience, unsupportedMethods))
      }
    }

    const normalizedData = parsedBody.data.allowedMethods === undefined
      ? parsedBody.data
      : {
          ...parsedBody.data,
          allowedMethods: normalizeEnforcementAllowedMethods(parsedBody.data.allowedMethods),
        }

    const commandBus = requestContext.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('security.enforcement.update', {
      input: {
        id: params.data.id,
        data: normalizedData,
      },
      ctx: requestContext.commandContext,
    })
    return NextResponse.json(result)
  } catch (error) {
    return await mapEnforcementError(error)
  }
}

export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  const requestContext = await resolveEnforcementContext(req)
  if (requestContext instanceof NextResponse) return requestContext

  const params = paramsSchema.safeParse(await context.params)
  if (!params.success) {
    return securityApiError(400, 'Invalid policy id.', { issues: params.error.issues })
  }

  try {
    const access = await resolveEnforcementAudienceAccess(requestContext)
    if (!access.backoffice && !access.portal) {
      return securityApiError(403, 'Forbidden')
    }
    const policy = await requestContext.enforcementService.getPolicyById(params.data.id)
    if (!policy) {
      return securityApiError(404, 'Enforcement policy not found')
    }
    const policyAudience = policy.audience ?? EnforcementAudience.BACKOFFICE
    if (!canAccessEnforcementAudience(access, policyAudience)) {
      return securityApiError(403, 'Forbidden')
    }
    await assertActorOwnsEnforcementScope(requestContext, policy.scope, scopeIdFromPolicy(policy), policyAudience)

    const commandBus = requestContext.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute('security.enforcement.delete', {
      input: { id: params.data.id },
      ctx: requestContext.commandContext,
    })
    return NextResponse.json(result)
  } catch (error) {
    return await mapEnforcementError(error)
  }
}

export const openApi = buildSecurityOpenApi({
  summary: 'Enforcement policy item routes',
  methods: {
    PUT: {
      summary: 'Update enforcement policy',
      pathParams: paramsSchema,
      requestBody: {
        contentType: 'application/json',
        schema: updateEnforcementPolicySchema,
      },
      responses: [
        { status: 200, description: 'Policy updated', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid input or attempted audience change', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Not authorized for the requested scope or audience', schema: securityErrorSchema },
        { status: 404, description: 'Policy not found', schema: securityErrorSchema },
        { status: 409, description: 'Conflict', schema: securityErrorSchema },
      ],
    },
    DELETE: {
      summary: 'Delete enforcement policy',
      pathParams: paramsSchema,
      responses: [
        { status: 200, description: 'Policy deleted', schema: okResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid policy id', schema: securityErrorSchema },
        { status: 401, description: 'Unauthorized', schema: securityErrorSchema },
        { status: 403, description: 'Not authorized for the requested scope or audience', schema: securityErrorSchema },
        { status: 404, description: 'Policy not found', schema: securityErrorSchema },
      ],
    },
  },
})
