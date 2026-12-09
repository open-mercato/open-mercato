import { NextResponse } from 'next/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { DashboardLayout, DashboardViewShare } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardViewShareUpdateSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { normalizeLayoutState } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import { isOrganizationShare, planViewShares, summarizeViewShares } from '@open-mercato/core/modules/dashboards/lib/viewShares'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema } from '../../openapi'

const SHARE_FEATURE = 'dashboards.views.share'
const SET_DEFAULT_FEATURE = 'dashboards.views.set-default'
const SHARE_ORGANIZATION_FEATURE = 'dashboards.views.share-organization'
const RESOURCE_KIND = 'dashboards.viewShares'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [SHARE_FEATURE] },
}

type ShareScope = { tenantId: string | null; organizationId: string | null }

async function loadOwnerShareRows(em: EntityManager, ownerUserId: string, presetId: string, scope: ShareScope) {
  return await findWithDecryption(em, DashboardViewShare, {
    ownerUserId,
    presetId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    hiddenAt: null,
    deletedAt: null,
  }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
}

async function ownerHasPreset(em: EntityManager, ownerUserId: string, presetId: string, scope: ShareScope): Promise<boolean> {
  const layout = await findOneWithDecryption(em, DashboardLayout, {
    userId: ownerUserId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  if (!layout) return false
  const state = normalizeLayoutState(layout.layoutJson)
  return (state.presets ?? []).some((preset) => preset.id === presetId)
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const presetId = url.searchParams.get('presetId')
  const listAll = !presetId && parseBooleanToken(url.searchParams.get('all')) === true
  if (!presetId && !listAll) return NextResponse.json({ error: 'presetId is required' }, { status: 400 })

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const rbacScope = { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }
  if (!(await rbac.userHasAllFeatures(String(auth.sub), [SHARE_FEATURE], rbacScope))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }
  if (!presetId) {
    const ownRows = await findWithDecryption(em, DashboardViewShare, {
      ownerUserId: String(auth.sub),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      hiddenAt: null,
      deletedAt: null,
    }, {}, { tenantId: scope.tenantId, organizationId: scope.organizationId })
    return NextResponse.json({
      views: summarizeViewShares(ownRows),
      canShareEveryone: await rbac.userHasAllFeatures(String(auth.sub), [SHARE_ORGANIZATION_FEATURE], rbacScope),
    })
  }
  const rows = await loadOwnerShareRows(em, String(auth.sub), presetId, scope)
  return NextResponse.json({
    presetId,
    userIds: rows.map((row) => row.recipientUserId).filter((value): value is string => !!value),
    roleIds: rows.map((row) => row.recipientRoleId).filter((value): value is string => !!value),
    everyone: rows.some(isOrganizationShare),
    isDefault: rows.some((row) => row.isDefault),
    canSetDefault: await rbac.userHasAllFeatures(String(auth.sub), [SET_DEFAULT_FEATURE], rbacScope),
    canShareEveryone: await rbac.userHasAllFeatures(String(auth.sub), [SHARE_ORGANIZATION_FEATURE], rbacScope),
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
  const rbac = container.resolve('rbacService') as RbacService
  const rbacScope = { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }
  if (!(await rbac.userHasAllFeatures(String(auth.sub), [SHARE_FEATURE], rbacScope))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const scope: ShareScope = { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null }
  const ownerUserId = String(auth.sub)

  if (!(await ownerHasPreset(em, ownerUserId, parsed.data.presetId, scope))) {
    return NextResponse.json({ error: 'View not found' }, { status: 404 })
  }

  const canSetDefault = await rbac.userHasAllFeatures(ownerUserId, [SET_DEFAULT_FEATURE], rbacScope)
  const isDefault = canSetDefault ? parsed.data.isDefault : false
  const canShareEveryone = await rbac.userHasAllFeatures(ownerUserId, [SHARE_ORGANIZATION_FEATURE], rbacScope)
  const everyone = canShareEveryone ? parsed.data.everyone : false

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
  const plan = planViewShares(existing, {
    userIds: parsed.data.userIds.filter((id) => id !== ownerUserId),
    roleIds: parsed.data.roleIds,
    everyone,
  })
  for (const row of plan.remove) em.remove(row)
  for (const row of plan.keep) row.isDefault = isDefault

  if (plan.addEveryone) {
    em.persist(em.create(DashboardViewShare, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ownerUserId,
      presetId: parsed.data.presetId,
      recipientUserId: null,
      recipientRoleId: null,
      isDefault,
      createdAt: new Date(),
    }))
  }
  for (const userId of plan.addUserIds) {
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
  for (const roleId of plan.addRoleIds) {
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
    everyone,
    isDefault,
    canSetDefault,
    canShareEveryone,
  })
}

const sharesGetDoc: OpenApiMethodDoc = {
  summary: 'List recipients of a shared dashboard view',
  description: 'Returns the users and roles the authenticated owner shared the given view with, and whether it is open to the whole organization. With `all=true` instead of `presetId` it returns `views`, a map of every shared view of the owner to its audience (`organization` or `selected`), and `canShareEveryone`.',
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
  description: 'Declaratively sets the recipient users/roles, the whole-organization flag (needs `dashboards.views.share-organization`, otherwise ignored) and the default flag for one of the owner\'s saved views.',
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
