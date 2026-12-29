import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

export const ENTITY_DEFINITION_RESOURCE_KIND = 'entities.entity'
export const FIELD_DEFINITION_RESOURCE_KIND = 'entities.field_definition'

type AuthenticatedContext = NonNullable<AuthContext>

type GuardOperation = 'create' | 'update' | 'delete' | 'custom'

type EntitiesMutationGuardContext = {
  container: AwilixContainer
  auth: AuthenticatedContext
  req: Request
  tenantId?: string | null
  organizationId?: string | null
  organizationScope?: OrganizationScope | null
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
  const userId = resolveActorUserId(ctx.auth)
  let organizationScope = ctx.organizationScope ?? null
  let tenantId = ctx.tenantId !== undefined ? ctx.tenantId : ctx.auth.tenantId
  let organizationId = ctx.organizationId

  if (!tenantId) {
    return { blockedResponse: null, runAfterSuccess: async () => undefined }
  }

  if (organizationId === undefined) {
    organizationScope = organizationScope ?? await resolveOrganizationScopeForRequest({
      container: ctx.container,
      auth: ctx.auth,
      request: ctx.req,
    })
    if (
      !organizationScope.tenantId
      || (ctx.auth.tenantId && organizationScope.tenantId !== ctx.auth.tenantId)
      || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
    ) {
      const denied = forbidden()
      return {
        blockedResponse: NextResponse.json(denied.body, { status: denied.status }),
        runAfterSuccess: async () => undefined,
      }
    }
    if (organizationScope.selectionRejected === true) {
      if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(organizationScope)) {
        const denied = forbidden()
        return {
          blockedResponse: NextResponse.json(denied.body, { status: denied.status }),
          runAfterSuccess: async () => undefined,
        }
      }
      const { translate } = await resolveTranslations()
      return {
        blockedResponse: NextResponse.json(
          {
            error: translate(
              'directory.errors.organizationSelectionInvalid',
              'Your selected organization is no longer available. Please re-select an organization and try again.',
            ),
            code: 'organization_selection_invalid',
          },
          { status: 422 },
        ),
        runAfterSuccess: async () => undefined,
      }
    }
    if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
      const denied = forbidden()
      return {
        blockedResponse: NextResponse.json(denied.body, { status: denied.status }),
        runAfterSuccess: async () => undefined,
      }
    }
    tenantId = organizationScope.tenantId
    organizationId = organizationScope.selectedId
      ?? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
        ? organizationScope.filterIds[0]
        : Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 1
          ? organizationScope.allowedIds[0]
          : null)
    if (
      organizationId !== null
      && (
        (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(organizationId))
        || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationId))
      )
    ) {
      const denied = forbidden()
      return {
        blockedResponse: NextResponse.json(denied.body, { status: denied.status }),
        runAfterSuccess: async () => undefined,
      }
    }
  }

  const guard = await runRouteMutationGuards({
    container: ctx.container,
    req: ctx.req,
    auth: {
      tenantId,
      organizationId: organizationId ?? null,
      ...(organizationScope ? { organizationScope } : {}),
      userId,
      featurePrincipalId: ctx.auth.sub,
    },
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
