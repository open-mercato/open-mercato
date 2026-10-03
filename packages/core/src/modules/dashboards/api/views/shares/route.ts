import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { hasFeature } from '@open-mercato/shared/security/features'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { DashboardLayout, DashboardViewShare } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardViewShareUpdateSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { normalizeLayoutState } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../openapi'

const SHARE_FEATURE = 'dashboards.views.share'
const SET_DEFAULT_FEATURE = 'dashboards.views.set-default'
const RESOURCE_KIND = 'dashboards.viewShares'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
}

type ShareScope = { tenantId: string | null; organizationId: string | null }

async function loadOwnerShareRows(em: EntityManager, ownerUserId: string, presetId: string, scope: ShareScope) {
  return await em.find(DashboardViewShare, {
    ownerUserId,
    presetId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    hiddenAt: null,
    deletedAt: null,
  })
}

async function ownerHasPreset(em: EntityManager, ownerUserId: string, presetId: string, scope: ShareScope): Promise<boolean> {
  const layout = await em.findOne(DashboardLayout, {
    userId: ownerUserId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
  if (!layout) return false
  const state = normalizeLayoutState(layout.layoutJson)
  return (state.presets ?? []).some((preset) => preset.id === presetId)
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const presetId = url.searchParams.get('presetId')
  if (!presetId) return NextResponse.json({ error: 'presetId is required' }, { status: 400 })

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as { loadAcl: (sub: string, scope: Record<string, unknown>) => Promise<{ isSuperAdmin?: boolean; features?: string[] }> }
  const acl = await rbac.loadAcl(String(auth.sub), { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  if (!acl.isSuperAdmin && !hasFeature(acl.features ?? [], SHARE_FEATURE)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }
  const rows = await loadOwnerShareRows(em, String(auth.sub), presetId, scope)
  return NextResponse.json({
    presetId,
    userIds: rows.map((row) => row.recipientUserId).filter((value): value is string => !!value),
    roleIds: rows.map((row) => row.recipientRoleId).filter((value): value is string => !!value),
    isDefault: rows.some((row) => row.isDefault),
    canSetDefault: !!acl.isSuperAdmin || hasFeature(acl.features ?? [], SET_DEFAULT_FEATURE),
  })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => null)
  const parsed = dashboardViewShareUpdateSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid request payload', issues: parsed.error.issues }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as { loadAcl: (sub: string, scope: Record<string, unknown>) => Promise<{ isSuperAdmin?: boolean; features?: string[] }> }
  const acl = await rbac.loadAcl(String(auth.sub), { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  if (!acl.isSuperAdmin && !hasFeature(acl.features ?? [], SHARE_FEATURE)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }
  const ownerUserId = String(auth.sub)

  if (!(await ownerHasPreset(em, ownerUserId, parsed.data.presetId, scope))) {
    return NextResponse.json({ error: 'View not found' }, { status: 404 })
  }

  const canSetDefault = !!acl.isSuperAdmin || hasFeature(acl.features ?? [], SET_DEFAULT_FEATURE)
  const isDefault = canSetDefault ? parsed.data.isDefault : false

  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: scope.tenantId ?? '',
    organizationId: scope.organizationId,
    userId: ownerUserId,
    resourceKind: RESOURCE_KIND,
    resourceId: parsed.data.presetId,
    operation: 'update',
    requestMethod: req.method,
    requestHeaders: req.headers,
    mutationPayload: parsed.data,
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
  }

  const existing = await loadOwnerShareRows(em, ownerUserId, parsed.data.presetId, scope)
  const nextUserIds = new Set(parsed.data.userIds.filter((id) => id !== ownerUserId))
  const nextRoleIds = new Set(parsed.data.roleIds)

  for (const row of existing) {
    const keep = row.recipientUserId
      ? nextUserIds.has(row.recipientUserId)
      : row.recipientRoleId
        ? nextRoleIds.has(row.recipientRoleId)
        : false
    if (!keep) {
      em.remove(row)
      continue
    }
    row.isDefault = isDefault
    if (row.recipientUserId) nextUserIds.delete(row.recipientUserId)
    if (row.recipientRoleId) nextRoleIds.delete(row.recipientRoleId)
  }

  for (const userId of nextUserIds) {
    em.persist(em.create(DashboardViewShare, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ownerUserId,
      presetId: parsed.data.presetId,
      recipientUserId: userId,
      recipientRoleId: null,
      isDefault,
      createdAt: new Date(),
    }))
  }
  for (const roleId of nextRoleIds) {
    em.persist(em.create(DashboardViewShare, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ownerUserId,
      presetId: parsed.data.presetId,
      recipientUserId: null,
      recipientRoleId: roleId,
      isDefault,
      createdAt: new Date(),
    }))
  }
  await em.flush()

  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: scope.tenantId ?? '',
      organizationId: scope.organizationId,
      userId: ownerUserId,
      resourceKind: RESOURCE_KIND,
      resourceId: parsed.data.presetId,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }

  return NextResponse.json({
    ok: true,
    presetId: parsed.data.presetId,
    userIds: parsed.data.userIds.filter((id) => id !== ownerUserId),
    roleIds: parsed.data.roleIds,
    isDefault,
    canSetDefault,
  })
}

const sharesGetDoc: OpenApiMethodDoc = {
  summary: 'List recipients of a shared dashboard view',
  description: 'Returns the users and roles the authenticated owner shared the given view with.',
  tags: [dashboardsTag],
  responses: [
    { status: 200, description: 'Current share recipients for the view.' },
  ],
  errors: [
    { status: 400, description: 'Missing view identifier', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to share views', schema: dashboardsErrorSchema },
  ],
}

const sharesPutDoc: OpenApiMethodDoc = {
  summary: 'Replace recipients of a shared dashboard view',
  description: 'Declaratively sets the recipient users/roles and the default flag for one of the owner\'s saved views.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: dashboardViewShareUpdateSchema,
    description: 'View id plus the full recipient set. Scope is derived from the authenticated session.',
  },
  responses: [
    { status: 200, description: 'Share recipients saved.' },
  ],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to share views', schema: dashboardsErrorSchema },
    { status: 404, description: 'View not found', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Manage dashboard view sharing',
  methods: {
    GET: sharesGetDoc,
    PUT: sharesPutDoc,
  },
}
