import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { DashboardUserWidgets } from '@open-mercato/core/modules/dashboards/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { userWidgetSettingsSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import {
  type WidgetAssignmentRbacService,
  canAssignWidgetsInScope,
  resolveWidgetAssignmentReadScope,
  resolveWidgetAssignmentRecordScope,
  resolveWidgetAssignmentTargetAccess,
} from '@open-mercato/core/modules/dashboards/lib/widgetAssignmentScope'
import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import {
  buildCrudErrorResponse,
  isUnresolvedScopeSentinel,
  throwIfSelectionRejected,
} from '@open-mercato/core/modules/dashboards/lib/authorizedOrgScope'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  dashboardsTag,
  dashboardsErrorSchema,
  dashboardUserWidgetsResponseSchema,
  dashboardUserWidgetsUpdateResponseSchema,
} from '../../openapi'

const FEATURE = 'dashboards.admin.assign-widgets'
const RESOURCE_KIND = 'dashboards.userWidgets'

async function resolveAllowedOrganizationIds(
  container: AppContainer,
  auth: NonNullable<AuthContext>,
  req: Request,
  isSuperAdmin: boolean,
): Promise<string[] | null | Response> {
  if (isSuperAdmin) return null
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId: auth.tenantId ?? null,
  })
  if (isUnresolvedScopeSentinel(organizationScope)) {
    return []
  }
  if (organizationScope.selectionRejected === true) {
    try {
      const { translate } = await resolveTranslations()
      throwIfSelectionRejected(organizationScope, req, translate)
    } catch (err) {
      if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
      throw err
    }
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return []
  }
  return organizationScope.allowedIds
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [FEATURE] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const userId = url.searchParams.get('userId')
  if (!userId) return NextResponse.json({ error: 'userId is required' }, { status: 400 })

  const container = await createRequestContainer()
  const em = container.resolve('em') as any
  const rbac = container.resolve('rbacService') as WidgetAssignmentRbacService
  const authorizedOrganizationId = await resolveDashboardOrganization(req, container, auth)
  if (authorizedOrganizationId instanceof Response) return authorizedOrganizationId

  const requestScope = { tenantId: auth.tenantId ?? null, organizationId: authorizedOrganizationId }
  const acl = typeof rbac.loadAcl === 'function'
    ? await rbac.loadAcl(auth.sub, requestScope)
    : { isSuperAdmin: false, features: [] }
  const canAssign = await canAssignWidgetsInScope({
    rbac,
    userId: String(auth.sub),
    feature: FEATURE,
    scope: requestScope,
    acl,
  })
  if (!canAssign) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const readScope = resolveWidgetAssignmentReadScope({
    auth: { tenantId: auth.tenantId ?? null, orgId: authorizedOrganizationId },
    isSuperAdmin: !!acl.isSuperAdmin,
    queryTenantId: url.searchParams.get('tenantId'),
    queryOrganizationId: url.searchParams.get('organizationId'),
    authorizedOrganizationId,
  })

  const allowedOrganizationIds = await resolveAllowedOrganizationIds(container, auth, req, !!acl.isSuperAdmin)
  if (allowedOrganizationIds instanceof Response) return allowedOrganizationIds

  const targetUserForRead = await em.findOne(User, { id: userId, deletedAt: null })
  const readAccess = resolveWidgetAssignmentTargetAccess({
    isSuperAdmin: !!acl.isSuperAdmin,
    scopeTenantId: readScope.tenantId,
    target: targetUserForRead,
    allowedOrganizationIds,
  })
  if (readAccess === 'forbidden') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (readAccess === 'not-found') {
    return NextResponse.json({ error: 'User not found' }, { status: 404 })
  }

  const { tenantId, organizationId } = resolveWidgetAssignmentRecordScope(targetUserForRead)
  if (!(await canAssignWidgetsInScope({
    rbac,
    userId: String(auth.sub),
    feature: FEATURE,
    scope: { tenantId, organizationId },
    isSuperAdmin: !!acl.isSuperAdmin,
  }))) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('dashboards.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const widgets = await loadAllWidgets()
  const targetAcl = typeof rbac.loadAcl === 'function'
    ? await rbac.loadAcl(userId, { tenantId, organizationId })
    : { isSuperAdmin: false, features: [] }
  const allowed = await resolveAllowedWidgetIds(
    em,
    {
      userId,
      tenantId,
      organizationId,
      features: targetAcl.features ?? [],
      isSuperAdmin: !!targetAcl.isSuperAdmin,
    },
    widgets,
  )

  const record = await em.findOne(DashboardUserWidgets, {
    userId,
    tenantId,
    organizationId,
    deletedAt: null,
  })

  const response = {
    mode: record ? record.mode : 'inherit',
    widgetIds: record && record.mode === 'override' ? record.widgetIdsJson : [],
    hasCustom: !!record && record.mode === 'override',
    effectiveWidgetIds: allowed,
    scope: { tenantId, organizationId },
  }

  return NextResponse.json(response)
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let payload: unknown
  try {
    payload = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = userWidgetSettingsSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid payload', issues: parsed.error.issues }, { status: 400 })
  }

  const container = await createRequestContainer()
  const { resolve } = container
  const em = resolve('em') as any
  const rbac = resolve('rbacService') as WidgetAssignmentRbacService
  const authorizedOrganizationId = await resolveDashboardOrganization(req, container, auth)
  if (authorizedOrganizationId instanceof Response) return authorizedOrganizationId

  const requestScope = { tenantId: auth.tenantId ?? null, organizationId: authorizedOrganizationId }
  const acl = typeof rbac.loadAcl === 'function'
    ? await rbac.loadAcl(auth.sub, requestScope)
    : { isSuperAdmin: false, features: [] }
  const canAssign = await canAssignWidgetsInScope({
    rbac,
    userId: String(auth.sub),
    feature: FEATURE,
    scope: requestScope,
    acl,
  })
  if (!canAssign) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const widgets = await loadAllWidgets()
  const validWidgetIds = new Set(widgets.map((w) => w.metadata.id))
  const submittedWidgetIds = parsed.data.widgetIds.filter((id) => validWidgetIds.has(id))

  const tenantId = auth.tenantId ?? null

  const allowedOrganizationIds = await resolveAllowedOrganizationIds(container, auth, req, !!acl.isSuperAdmin)
  if (allowedOrganizationIds instanceof Response) return allowedOrganizationIds

  const targetUser = await em.findOne(User, { id: parsed.data.userId, deletedAt: null })
  const writeAccess = resolveWidgetAssignmentTargetAccess({
    isSuperAdmin: !!acl.isSuperAdmin,
    scopeTenantId: tenantId,
    target: targetUser,
    allowedOrganizationIds,
  })
  if (writeAccess === 'forbidden') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (writeAccess === 'not-found') {
    return NextResponse.json({ error: 'User not found' }, { status: 404 })
  }
  const recordScope = resolveWidgetAssignmentRecordScope(targetUser)
  if (!(await canAssignWidgetsInScope({
    rbac,
    userId: String(auth.sub),
    feature: FEATURE,
    scope: recordScope,
    isSuperAdmin: !!acl.isSuperAdmin,
  }))) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('dashboards.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      userId: String(auth.sub),
      tenantId: recordScope.tenantId ?? '',
      organizationId: recordScope.organizationId,
    },
    input: {
      resourceKind: RESOURCE_KIND,
      resourceId: parsed.data.userId,
      operation: 'update',
      mutationPayload: { userId: parsed.data.userId, mode: parsed.data.mode, widgetIds: submittedWidgetIds },
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const effective = userWidgetSettingsSchema.safeParse({
    mode: parsed.data.mode,
    widgetIds: submittedWidgetIds,
    ...guardResult.modifiedPayload,
    userId: parsed.data.userId,
  })
  if (!effective.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({
      error: translate('dashboards.errors.invalidPayload', 'Invalid payload'),
      issues: effective.error.issues,
    }, { status: 400 })
  }
  const widgetIds = effective.data.widgetIds.filter((id) => validWidgetIds.has(id))

  let record = await em.findOne(DashboardUserWidgets, {
    userId: parsed.data.userId,
    tenantId: recordScope.tenantId,
    organizationId: recordScope.organizationId,
    deletedAt: null,
  })

  if (effective.data.mode === 'inherit') {
    if (record) {
      await em.remove(record).flush()
    }
    await guardResult.runAfterSuccess()
    return NextResponse.json({ ok: true, mode: 'inherit', widgetIds: [] })
  }

  if (!record) {
    record = em.create(DashboardUserWidgets, {
      userId: parsed.data.userId,
      tenantId: recordScope.tenantId,
      organizationId: recordScope.organizationId,
      mode: 'override',
      widgetIdsJson: widgetIds,
    })
    em.persist(record)
  } else {
    record.mode = 'override'
    record.widgetIdsJson = widgetIds
  }
  await em.flush()

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true, mode: 'override', widgetIds })
}

const userWidgetsQuerySchema = z.object({
  userId: z.string().uuid(),
  tenantId: z.string().uuid().optional().describe('Superadmin only: tenant to look the user up in. Defaults to the caller\'s session tenant.'),
  organizationId: z.string().uuid().optional().describe('Deprecated and ignored: overrides are read from the target user\'s own organization.'),
})

const userWidgetsGetDoc: OpenApiMethodDoc = {
  summary: 'Read widget overrides for a user',
  description: 'Returns the widgets inherited and explicitly configured for the requested user within that user\'s own tenant and organization.',
  tags: [dashboardsTag],
  query: userWidgetsQuerySchema,
  responses: [
    { status: 200, description: 'Widget settings for the user.', schema: dashboardUserWidgetsResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Missing user identifier', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to manage user widgets, the target user\'s organization is outside your organization visibility, or you lack the widget-assignment feature in that organization', schema: dashboardsErrorSchema },
    { status: 404, description: 'User not found', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
  ],
}

const userWidgetsPutDoc: OpenApiMethodDoc = {
  summary: 'Update user-specific dashboard widgets',
  description: 'Sets the widget override mode and allowed widgets for a user. Passing `mode: inherit` clears overrides.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: userWidgetSettingsSchema,
    description: 'User identifier, override mode, and widget ids. The override is stored under the target user\'s own tenant and organization.',
  },
  responses: [
    { status: 200, description: 'Overrides saved.', schema: dashboardUserWidgetsUpdateResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid payload or unknown widgets', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to manage user widgets, the target user\'s organization is outside your organization visibility, or you lack the widget-assignment feature in that organization', schema: dashboardsErrorSchema },
    { status: 404, description: 'User not found', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Manage user-level dashboard widgets',
  methods: {
    GET: userWidgetsGetDoc,
    PUT: userWidgetsPutDoc,
  },
}
