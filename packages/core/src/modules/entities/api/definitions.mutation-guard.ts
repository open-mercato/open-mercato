import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'

export const ENTITY_DEFINITION_RESOURCE_KIND = 'entities.entity'
export const FIELD_DEFINITION_RESOURCE_KIND = 'entities.field_definition'

type AuthenticatedContext = NonNullable<AuthContext>

type GuardOperation = 'create' | 'update' | 'delete' | 'custom'

type EntitiesMutationGuardContext = {
  container: AwilixContainer
  auth: AuthenticatedContext
  req: Request
  resourceKind: string
  resourceId: string
  operation: GuardOperation
  mutationPayload?: Record<string, unknown> | null
}

type EntitiesMutationGuardHandle = {
  blockedResponse: NextResponse | null
  modifiedPayload?: Record<string, unknown>
  runAfterSuccess: () => Promise<void>
}

function resolveActorUserId(auth: AuthenticatedContext): string {
  return auth.userId ?? auth.sub
}

export async function beginEntitiesMutationGuard(
  ctx: EntitiesMutationGuardContext,
): Promise<EntitiesMutationGuardHandle> {
  const tenantId = ctx.auth.tenantId
  const userId = resolveActorUserId(ctx.auth)
  if (!tenantId) {
    return { blockedResponse: null, runAfterSuccess: async () => undefined }
  }

  const guard = await runRouteMutationGuards({
    container: ctx.container,
    req: ctx.req,
    auth: { tenantId, organizationId: ctx.auth.orgId, userId, featurePrincipalId: ctx.auth.sub },
    legacyOperation: ctx.operation,
    input: {
      resourceKind: ctx.resourceKind,
      resourceId: ctx.resourceId,
      operation: ctx.operation,
      mutationPayload: ctx.mutationPayload,
    },
  })
  if (!guard.ok) {
    return {
      blockedResponse: NextResponse.json(guard.errorBody, { status: guard.errorStatus }),
      runAfterSuccess: async () => undefined,
    }
  }
  return { blockedResponse: null, modifiedPayload: guard.modifiedPayload, runAfterSuccess: guard.runAfterSuccess }
}
