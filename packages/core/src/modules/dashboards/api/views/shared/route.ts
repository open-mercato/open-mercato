import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveDashboardOrganization } from '../../../lib/layoutScope'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { DashboardLayout, DashboardViewShare } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardViewHideSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { normalizeLayoutState } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../openapi'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { dashboardsErrorResponse } from '../../../lib/apiErrors'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view'] },
  POST: { requireAuth: true, requireFeatures: ['dashboards.view'] },
}

type ShareScope = { tenantId: string | null; organizationId: string | null }

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)

  const container = await createRequestContainer()
  // Isolate shared layouts from the current user’s managed dashboard entities.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId }
  const viewerId = await resolveUserDataSubject(em, auth)
  if (!viewerId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const viewerRoles = await findWithDecryption(
    em,
    UserRole,
    { user: viewerId as never, deletedAt: null },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const roleIds = viewerRoles.map((userRole) => String((userRole.role as { id?: string })?.id ?? userRole.role))

  const rows = await findWithDecryption(em, DashboardViewShare, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
    $or: [
      { recipientUserId: viewerId },
      ...(roleIds.length > 0 ? [{ recipientRoleId: { $in: roleIds } }] : []),
      { recipientUserId: null, recipientRoleId: null },
    ],
  }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  const relevant = rows.filter((row) => row.ownerUserId !== viewerId)
  if (relevant.length === 0) return NextResponse.json({ views: [] })

  const hiddenKeys = new Set(
    relevant
      .filter((row) => row.recipientUserId === viewerId && row.hiddenAt)
      .map((row) => `${row.ownerUserId}:${row.presetId}`),
  )
  const activeRows = relevant.filter((row) => !row.hiddenAt)

  const byView = new Map<string, { ownerUserId: string; presetId: string; isDefault: boolean }>()
  for (const row of activeRows) {
    const key = `${row.ownerUserId}:${row.presetId}`
    const entry = byView.get(key) ?? { ownerUserId: row.ownerUserId, presetId: row.presetId, isDefault: false }
    entry.isDefault = entry.isDefault || row.isDefault
    byView.set(key, entry)
  }
  if (byView.size === 0) return NextResponse.json({ views: [] })

  const ownerIds = [...new Set([...byView.values()].map((entry) => entry.ownerUserId))]
  const [ownerLayouts, owners] = await Promise.all([
    findWithDecryption(em, DashboardLayout, {
      userId: { $in: ownerIds },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId }),
    findWithDecryption(
      em,
      User,
      { id: { $in: ownerIds }, deletedAt: null },
      {},
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    ),
  ])
  const layoutByOwner = new Map(ownerLayouts.map((layout) => [layout.userId, layout]))
  const ownerById = new Map(owners.map((owner) => [owner.id, owner]))

  const effectiveFeatures = await rbac.getEffectiveFeatures(auth.sub, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  const widgets = await loadAllWidgets()
  const allowedIds = new Set(await resolveAllowedWidgetIds(
    em,
    {
      userId: viewerId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      features: effectiveFeatures,
      isSuperAdmin: false,
    },
    widgets,
  ))

  const views: Array<Record<string, unknown>> = []
  for (const entry of byView.values()) {
    const layout = layoutByOwner.get(entry.ownerUserId)
    if (!layout) continue
    const state = normalizeLayoutState(layout.layoutJson)
    const preset = (state.presets ?? []).find((candidate) => candidate.id === entry.presetId)
    if (!preset) continue
    const owner = ownerById.get(entry.ownerUserId)
    views.push({
      ownerUserId: entry.ownerUserId,
      ownerLabel: owner?.name ?? owner?.email ?? null,
      presetId: entry.presetId,
      name: preset.name,
      items: preset.items.filter((item) => allowedIds.has(item.widgetId)),
      preferences: preset.preferences ?? null,
      isDefault: entry.isDefault,
      hidden: hiddenKeys.has(`${entry.ownerUserId}:${entry.presetId}`),
    })
  }
  views.sort((left, right) => String(left.name).localeCompare(String(right.name)))

  return NextResponse.json({ views })
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)

  const body = await readJsonSafe(req, null)
  const parsed = dashboardViewHideSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: parsed.error.issues })
  }

  const container = await createRequestContainer()
  // Isolate shared layouts from the current user’s managed dashboard entities.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId }
  const viewerId = await resolveUserDataSubject(em, auth)
  if (!viewerId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId, userId: auth.sub },
    input: {
      resourceKind: 'dashboards.viewShareVisibility',
      resourceId: `${parsed.data.ownerUserId}:${parsed.data.presetId}`,
      operation: 'update',
      mutationPayload: parsed.data,
    },
  })
  if (!guardResult.ok) return guardResult.response
  if (guardResult.modifiedPayload) {
    const updated = dashboardViewHideSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) {
      return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: updated.error.issues })
    }
    parsed.data = updated.data
  }

  const directRows = await findWithDecryption(em, DashboardViewShare, {
    ownerUserId: parsed.data.ownerUserId,
    presetId: parsed.data.presetId,
    recipientUserId: viewerId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  if (directRows.length > 0) {
    for (const row of directRows) row.hiddenAt = new Date()
  } else {
    em.persist(em.create(DashboardViewShare, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ownerUserId: parsed.data.ownerUserId,
      presetId: parsed.data.presetId,
      recipientUserId: viewerId,
      recipientRoleId: null,
      isDefault: false,
      hiddenAt: new Date(),
      createdAt: new Date(),
    }))
  }
  await em.flush()

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true })
}

const sharedGetDoc: OpenApiMethodDoc = {
  summary: 'List dashboard views shared with the current user',
  description: 'Resolves direct and role-based shares into readable views, with widgets the viewer cannot access removed.',
  tags: [dashboardsTag],
  responses: [
    { status: 200, description: 'Views shared with the caller.' },
  ],
  errors: [
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
  ],
}

const sharedHideDoc: OpenApiMethodDoc = {
  summary: 'Hide a shared dashboard view from the current user\'s list',
  description: 'Stores a per-user marker so the shared view stops appearing for the caller.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: dashboardViewHideSchema,
    description: 'Owner and view identifiers.',
  },
  responses: [
    { status: 200, description: 'View hidden.' },
  ],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Consume dashboard views shared with the user',
  methods: {
    GET: sharedGetDoc,
    POST: sharedHideDoc,
  },
}
