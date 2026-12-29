import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { EntityManager } from '@mikro-orm/core'
import { CustomEntity } from '@open-mercato/core/modules/entities/data/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { canReadEntityMetadata, getDeclaredCustomEntityRestriction } from '../lib/entityAcl'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['entities.records.view'] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth || !auth.tenantId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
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
      {
        status: 422,
        headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE },
      },
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const organizationId = organizationScope.selectedId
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
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const tenantId = organizationScope.tenantId
  const { resolve } = container
  const em = resolve('em') as EntityManager
  const cache = resolve('cache') as any
  const rbac = resolve('rbacService') as RbacService
  const scopedOrgIds = organizationId !== null
    ? [organizationId]
    : Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length > 0
      ? Array.from(new Set(organizationScope.filterIds))
      : Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length > 0
        ? Array.from(new Set(organizationScope.allowedIds))
        : [null]
  const acls = await Promise.all(
    scopedOrgIds.map((scopedOrgId) => rbac.loadAcl(auth.sub ?? '', {
      tenantId,
      organizationId: scopedOrgId,
    })),
  )

  const where: any = {
    isActive: true,
    showInSidebar: true,
  }
  where.$and = [
    { $or: [{ tenantId }, { tenantId: null }] },
  ]

  const cacheKey = `entities:sidebar:v2:${tenantId}`
  let candidates: Array<{
    entityId: string
    label: string
    href: string
    accessRestricted: boolean
  }> | null = null
  try {
    if (cache) {
      const cached = await cache.get(cacheKey)
      if (cached && Array.isArray(cached.candidates)) candidates = cached.candidates
    }
  } catch {}

  if (!candidates) {
    const entities = await em.find(CustomEntity as any, where as any, { orderBy: { label: 'asc' } as any })
    candidates = (entities as any[]).map((entity) => ({
      entityId: entity.entityId,
      label: entity.label,
      href: `/backend/entities/user/${encodeURIComponent(entity.entityId)}/records`,
      accessRestricted: getDeclaredCustomEntityRestriction(entity.entityId)
        ?? entity.accessRestricted === true,
    }))
    try {
      if (cache) {
        await cache.set(cacheKey, { candidates }, { tags: [`nav:entities:${tenantId}`] })
      }
    } catch {}
  }

  const items = candidates
    .filter((entity) => acls.some((acl) => canReadEntityMetadata({
      entityId: entity.entityId,
      isCustomEntity: true,
      isRestricted: entity.accessRestricted,
      acl,
    })))
    .map((entity) => ({
      entityId: entity.entityId,
      label: entity.label,
      href: entity.href,
    }))
  const payload = { items }
  return NextResponse.json(payload)
}

const sidebarEntitiesResponseSchema = z.object({
  items: z.array(
    z.object({
      entityId: z.string(),
      label: z.string(),
      href: z.string(),
    })
  ),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Entities',
  summary: 'List sidebar entities',
  methods: {
    GET: {
      summary: 'Get sidebar entities',
      description: 'Returns custom entities flagged with `showInSidebar` for the current tenant/org scope.',
      responses: [
        {
          status: 200,
          description: 'Sidebar entities for navigation',
          schema: sidebarEntitiesResponseSchema,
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
          status: 422,
          description: 'Selected organization is no longer available',
          schema: z.object({ error: z.string(), code: z.literal('organization_selection_invalid') }),
        },
      ],
    },
  },
}
