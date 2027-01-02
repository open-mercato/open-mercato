import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DashboardRoleWidgets } from '@open-mercato/core/modules/dashboards/data/entities'
import { Role } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { roleWidgetSettingsSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import {
  type AuthScopeInput,
  type WidgetAssignmentRbacService,
  canAssignWidgetsInScope,
  resolveWidgetAssignmentReadScope,
  resolveWidgetAssignmentTargetAccess,
} from '@open-mercato/core/modules/dashboards/lib/widgetAssignmentScope'
import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  dashboardsTag,
  dashboardsErrorSchema,
  dashboardRoleWidgetsResponseSchema,
  dashboardRoleWidgetsUpdateResponseSchema,
} from '../../openapi'

const FEATURE = 'dashboards.admin.assign-widgets'
const RESOURCE_KIND = 'dashboards.roleWidgets'

function pickBestRecord(records: DashboardRoleWidgets[], tenantId: string | null, organizationId: string | null): DashboardRoleWidgets | null {
  let best: DashboardRoleWidgets | null = null
  let bestScore = -1
  for (const record of records) {
    if (record.deletedAt) continue
    if (record.tenantId && tenantId && record.tenantId !== tenantId) continue
    if (record.tenantId && !tenantId) continue
    if (record.organizationId && organizationId && record.organizationId !== organizationId) continue
    if (record.organizationId && !organizationId) continue
    const score = (record.tenantId ? 1 : 0) + (record.organizationId ? 2 : 0)
    if (score > bestScore) {
      best = record
      bestScore = score
    }
  }
  return best
}

async function resolveRoleWidgetScope(
  em: EntityManager,
  role: Role | null,
  auth: AuthScopeInput,
  isSuperAdmin: boolean,
  requestedTenantId?: string | null,
  requestedOrganizationId?: string | null,
  authorizedOrganizationId?: string | null,
) {
  const roleTenantId = role?.tenantId ?? null
  const scope = resolveWidgetAssignmentReadScope({
    auth,
    isSuperAdmin,
    queryTenantId: requestedTenantId || roleTenantId,
    queryOrganizationId: requestedOrganizationId,
    authorizedOrganizationId,
  })
  const access = resolveWidgetAssignmentTargetAccess({ isSuperAdmin, scopeTenantId: scope.tenantId, target: role })
  if (access === 'forbidden') return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  if (access === 'not-found') return NextResponse.json({ error: 'Role not found' }, { status: 404 })

  if (!isSuperAdmin) return scope

  const organizationId = requestedOrganizationId || (
    scope.tenantId === auth.tenantId ? scope.organizationId : null
  )
  if (!organizationId) return { ...scope, organizationId: null }

  const parsedOrganizationId = z.string().uuid().safeParse(organizationId)
  if (!parsedOrganizationId.success) return invalidPayloadResponse(parsedOrganizationId.error)
  const organization = roleTenantId
    ? await findOneWithDecryption(em, Organization, {
      id: organizationId,
      tenant: roleTenantId,
      deletedAt: null,
    }, undefined, { tenantId: roleTenantId, organizationId })
    : null
  if (!organization) {
    const { t } = await resolveTranslations()
    return NextResponse.json({ error: t('directory.organizations.form.errors.notFound') }, { status: 404 })
  }
  return { ...scope, organizationId }
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [FEATURE] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const url = new URL(req.url)
  const roleId = url.searchParams.get('roleId')
  if (!roleId) return NextResponse.json({ error: 'roleId is required' }, { status: 400 })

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

  const role = await findOneWithDecryption(em, Role, { id: roleId, deletedAt: null })
  const scope = await resolveRoleWidgetScope(
    em, role, { tenantId: auth.tenantId ?? null, orgId: authorizedOrganizationId }, !!acl.isSuperAdmin,
    url.searchParams.get('tenantId'), url.searchParams.get('organizationId'),
    authorizedOrganizationId,
  )
  if (scope instanceof NextResponse) return scope
  const { tenantId, organizationId } = scope

  const records = await em.find(DashboardRoleWidgets, { roleId, deletedAt: null })
  const best = pickBestRecord(records, tenantId, organizationId)

  const response = {
    widgetIds: best ? best.widgetIdsJson : [],
    hasCustom: !!best,
    scope: {
      tenantId,
      organizationId,
    },
  }

  return NextResponse.json(response)
}

function invalidPayloadResponse(error: z.ZodError) {
  return NextResponse.json({ error: 'Invalid payload', issues: error.issues }, { status: 400 })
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
  const parsed = roleWidgetSettingsSchema.safeParse(payload)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)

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
  const allowedWidgetIds = parsed.data.widgetIds.filter((id) => validWidgetIds.has(id))

  const role = await findOneWithDecryption(em, Role, { id: parsed.data.roleId, deletedAt: null })
  const scope = await resolveRoleWidgetScope(
    em, role, { tenantId: auth.tenantId ?? null, orgId: authorizedOrganizationId }, !!acl.isSuperAdmin,
    undefined, undefined,
    authorizedOrganizationId,
  )
  if (scope instanceof NextResponse) return scope
  const { tenantId, organizationId } = scope

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId: tenantId ?? '', organizationId, userId: String(auth.sub) },
    input: {
      resourceKind: RESOURCE_KIND,
      resourceId: parsed.data.roleId,
      operation: 'update',
      mutationPayload: { roleId: parsed.data.roleId, widgetIds: allowedWidgetIds },
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = roleWidgetSettingsSchema.safeParse({ ...guardResult.modifiedPayload, roleId: parsed.data.roleId })
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }
  const widgetIds = guardResult.modifiedPayload
    ? parsed.data.widgetIds.filter((id) => validWidgetIds.has(id))
    : allowedWidgetIds

  let record = await em.findOne(DashboardRoleWidgets, {
    roleId: parsed.data.roleId,
    tenantId,
    organizationId,
    deletedAt: null,
  })

  if (!widgetIds.length) {
    if (record) {
      await em.remove(record).flush()
    }
    await guardResult.runAfterSuccess()
    return NextResponse.json({ ok: true, widgetIds: [] })
  }

  if (!record) {
    record = em.create(DashboardRoleWidgets, {
      roleId: parsed.data.roleId,
      tenantId,
      organizationId,
      widgetIdsJson: widgetIds,
    })
    em.persist(record)
  } else {
    record.widgetIdsJson = widgetIds
  }
  await em.flush()

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true, widgetIds })
}

const roleWidgetsQuerySchema = z.object({
  roleId: z.string().uuid(),
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().optional(),
})

const roleWidgetsGetDoc: OpenApiMethodDoc = {
  summary: 'Fetch widget assignments for a role',
  description: 'Returns the widgets explicitly assigned to the given role together with the evaluation scope.',
  tags: [dashboardsTag],
  query: roleWidgetsQuerySchema,
  responses: [
    { status: 200, description: 'Current widget configuration for the role.', schema: dashboardRoleWidgetsResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Missing role identifier', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to manage role widgets', schema: dashboardsErrorSchema },
    { status: 404, description: 'Role or organization not found', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
  ],
}

const roleWidgetsPutDoc: OpenApiMethodDoc = {
  summary: 'Update widgets assigned to a role',
  description: 'Persists the widget list for a role within the provided tenant and organization scope.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: roleWidgetSettingsSchema,
    description: 'Role identifier and the widget ids that should remain assigned. Superadmin writes use the role tenant and a verified organization selection when it belongs to that tenant. Other callers use their authorized selected organization scope.',
  },
  responses: [
    { status: 200, description: 'Widgets updated successfully.', schema: dashboardRoleWidgetsUpdateResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid payload or unknown widgets', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to manage role widgets', schema: dashboardsErrorSchema },
    { status: 404, description: 'Role or organization not found', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Manage dashboard widgets assigned to a role',
  methods: {
    GET: roleWidgetsGetDoc,
    PUT: roleWidgetsPutDoc,
  },
}
