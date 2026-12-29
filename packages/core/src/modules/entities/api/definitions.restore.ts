import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CacheStrategy } from '@open-mercato/cache'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isAllOrganizationsSelection } from '@open-mercato/shared/lib/scope/cookies'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import {
  getSelectedOrganizationFromRequest,
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { invalidateDefinitionsCache } from './definitions.cache'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  beginEntitiesMutationGuard,
  FIELD_DEFINITION_RESOURCE_KIND,
} from './definitions.mutation-guard'
import {
  createExactDefinitionWhere,
  resolveDefinitionScopeFromOrganizationScope,
  type DefinitionMutationScope,
} from '../lib/definition-scope'
import { isAddressCustomFieldHost, isSupportedAddressCustomField } from '../lib/addressCustomFieldPolicy'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['entities.definitions.manage'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  let body: any
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  const { entityId, key } = body || {}
  if (!entityId || !key) return NextResponse.json({ error: 'entityId and key are required' }, { status: 400 })

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ auth, container, request: req })
  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== auth.tenantId
    || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (organizationScope.selectionRejected === true) {
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(organizationScope)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      { status: 422 },
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  let scope: DefinitionMutationScope
  if (organizationScope.selectedId) {
    if (
      (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(organizationScope.selectedId))
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationScope.selectedId))
    ) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    scope = {
      tenantId: organizationScope.tenantId,
      organizationId: organizationScope.selectedId,
    }
  } else if (Array.isArray(organizationScope.allowedIds)) {
    const singleFilterId = Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
      ? organizationScope.filterIds[0]
      : null
    const singleAllowedId = organizationScope.allowedIds.length === 1
      ? organizationScope.allowedIds[0]
      : null
    const resolvedOrgId = singleFilterId ?? singleAllowedId
    if (
      !resolvedOrgId
      || !organizationScope.allowedIds.includes(resolvedOrgId)
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(resolvedOrgId))
    ) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    scope = {
      tenantId: organizationScope.tenantId,
      organizationId: resolvedOrgId,
    }
  } else {
    const requestedSelection = typeof getSelectedOrganizationFromRequest === 'function'
      ? getSelectedOrganizationFromRequest(req)
      : null
    scope = isAllOrganizationsSelection(requestedSelection)
      ? { tenantId: organizationScope.tenantId, organizationId: null }
      : resolveDefinitionScopeFromOrganizationScope(auth, organizationScope)
  }

  const { resolve } = container
  const em = resolve('em') as any
  let cache: CacheStrategy | undefined
  try {
    cache = resolve('cache') as CacheStrategy
  } catch {}

  const where: any = createExactDefinitionWhere(entityId, key, scope)
  const def = await em.findOne(CustomFieldDef, where)
  if (!def) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const guard = await beginEntitiesMutationGuard({
    container,
    auth,
    req,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    organizationScope,
    resourceKind: FIELD_DEFINITION_RESOURCE_KIND,
    resourceId: def.id,
    operation: 'custom',
    mutationPayload: { entityId, key },
  })
  if (guard.blockedResponse) return guard.blockedResponse
  if (isAddressCustomFieldHost(entityId) && !isSupportedAddressCustomField(def.key, def.kind)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('entities.customFields.address.unsupportedDefinition', 'This field name or type is unavailable for addresses.') }, { status: 400 })
  }

  ;(def as any).deletedAt = null
  ;(def as any).isActive = true
  ;(def as any).updatedAt = new Date()
  em.persist(def)
  await em.flush()
  await guard.runAfterSuccess()
  await invalidateDefinitionsCache(cache, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    entityIds: [entityId],
  })
  return NextResponse.json({ ok: true })
}

const restoreDefinitionRequestSchema = z.object({
  entityId: z.string(),
  key: z.string(),
})

const restoreDefinitionResponseSchema = z.object({
  ok: z.literal(true),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Entities',
  summary: 'Restore soft-deleted custom field definitions',
  methods: {
    POST: {
      summary: 'Restore definition',
      description: 'Reactivates a previously soft-deleted definition within the current tenant/org scope.',
      requestBody: {
        contentType: 'application/json',
        schema: restoreDefinitionRequestSchema,
      },
      responses: [
        {
          status: 200,
          description: 'Definition restored',
          schema: restoreDefinitionResponseSchema,
        },
        {
          status: 400,
          description: 'Missing entity id or key',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 401,
          description: 'Missing authentication',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 403,
          description: 'Forbidden or empty organization scope',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 404,
          description: 'Definition not found',
          schema: z.object({ error: z.string() }),
        },
        {
          status: 422,
          description: 'Selected organization is no longer available',
          schema: z.object({ error: z.string(), code: z.literal('organization_selection_invalid') }),
        },
      ],
    },
  },
}
