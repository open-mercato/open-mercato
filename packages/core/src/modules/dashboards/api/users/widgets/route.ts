import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { DashboardUserWidgets } from '@open-mercato/core/modules/dashboards/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { userWidgetSettingsSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import {
  resolveWidgetAssignmentReadScope,
  resolveWidgetAssignmentRecordScope,
  resolveWidgetAssignmentTargetAccess,
} from '@open-mercato/core/modules/dashboards/lib/widgetAssignmentScope'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
<<<<<<< HEAD
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
=======
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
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
): Promise<string[] | null> {
  if (isSuperAdmin) return null
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId: auth.tenantId ?? null,
  })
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
  const rbac = container.resolve('rbacService') as any
  const acl = await rbac.loadAcl(auth.sub, { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  if (!authorizeFeatures([FEATURE], {
    grantedFeatures: acl.features ?? [],
    unrestricted: !!acl.isSuperAdmin,
  })) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const readScope = resolveWidgetAssignmentReadScope({
    auth: { tenantId: auth.tenantId ?? null, orgId: auth.orgId ?? null },
    isSuperAdmin: !!acl.isSuperAdmin,
    queryTenantId: url.searchParams.get('tenantId'),
    queryOrganizationId: url.searchParams.get('organizationId'),
  })

  const targetUserForRead = await em.findOne(User, { id: userId, deletedAt: null })
  const readAccess = resolveWidgetAssignmentTargetAccess({
    isSuperAdmin: !!acl.isSuperAdmin,
    scopeTenantId: readScope.tenantId,
    target: targetUserForRead,
    allowedOrganizationIds: await resolveAllowedOrganizationIds(container, auth, req, !!acl.isSuperAdmin),
  })
  if (readAccess === 'forbidden') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (readAccess === 'not-found') {
    return NextResponse.json({ error: 'User not found' }, { status: 404 })
  }

  const { tenantId, organizationId } = resolveWidgetAssignmentRecordScope(targetUserForRead)
  if (!(await rbac.userHasAllFeatures(String(auth.sub), [FEATURE], { tenantId, organizationId }))) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('dashboards.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const widgets = await loadAllWidgets()
  const targetAcl = await rbac.loadAcl(userId, { tenantId, organizationId })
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
  const rbac = resolve('rbacService') as any
  const acl = await rbac.loadAcl(auth.sub, { tenantId: auth.tenantId ?? null, organizationId: auth.orgId ?? null })
  if (!authorizeFeatures([FEATURE], {
    grantedFeatures: acl.features ?? [],
    unrestricted: !!acl.isSuperAdmin,
  })) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const widgets = await loadAllWidgets()
  const validWidgetIds = new Set(widgets.map((w) => w.metadata.id))
<<<<<<< HEAD
  const widgetIds = parsed.data.widgetIds.filter((id) => validWidgetIds.has(id))
=======
  const submittedWidgetIds = parsed.data.widgetIds.filter((id) => validWidgetIds.has(id))
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))

  const tenantId = auth.tenantId ?? null

  const targetUser = await em.findOne(User, { id: parsed.data.userId, deletedAt: null })
  const writeAccess = resolveWidgetAssignmentTargetAccess({
    isSuperAdmin: !!acl.isSuperAdmin,
    scopeTenantId: tenantId,
    target: targetUser,
    allowedOrganizationIds: await resolveAllowedOrganizationIds(container, auth, req, !!acl.isSuperAdmin),
  })
  if (writeAccess === 'forbidden') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }
  if (writeAccess === 'not-found') {
    return NextResponse.json({ error: 'User not found' }, { status: 404 })
  }
  const recordScope = resolveWidgetAssignmentRecordScope(targetUser)
  if (!(await rbac.userHasAllFeatures(String(auth.sub), [FEATURE], recordScope))) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('dashboards.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

<<<<<<< HEAD
  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: tenantId ?? '',
    organizationId,
    userId: String(auth.sub),
    resourceKind: RESOURCE_KIND,
    resourceId: parsed.data.userId,
    operation: 'update',
    requestMethod: req.method,
    requestHeaders: req.headers,
    mutationPayload: { userId: parsed.data.userId, mode: parsed.data.mode, widgetIds },
=======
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
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
  }
<<<<<<< HEAD
=======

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
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))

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
    if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
      await runCrudMutationGuardAfterSuccess(container, {
        tenantId: tenantId ?? '',
        organizationId,
        userId: String(auth.sub),
        resourceKind: RESOURCE_KIND,
        resourceId: parsed.data.userId,
        operation: 'update',
        requestMethod: req.method,
        requestHeaders: req.headers,
        metadata: guardResult.metadata ?? null,
      })
    }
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

  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: tenantId ?? '',
      organizationId,
      userId: String(auth.sub),
      resourceKind: RESOURCE_KIND,
      resourceId: parsed.data.userId,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }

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
