import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolvePublicWidgetModuleId } from '@open-mercato/core/modules/dashboards/lib/publicWidgetModuleId'
import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import {
  type WidgetAssignmentRbacService,
  canAssignWidgetsInScope,
} from '@open-mercato/core/modules/dashboards/lib/widgetAssignmentScope'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsTag, dashboardsErrorSchema, dashboardWidgetCatalogSchema } from '../openapi'

const FEATURE = 'dashboards.admin.assign-widgets'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [FEATURE] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  const authorizedOrganizationId = await resolveDashboardOrganization(req, container, auth)
  if (authorizedOrganizationId instanceof Response) return authorizedOrganizationId

  const rbac = container.resolve('rbacService') as WidgetAssignmentRbacService
  const requestScope = { tenantId: auth.tenantId ?? null, organizationId: authorizedOrganizationId }
  const acl = (authorizedOrganizationId === null || typeof rbac.userHasAllFeatures !== 'function')
    && typeof rbac.loadAcl === 'function'
    ? await rbac.loadAcl(auth.sub, requestScope)
    : null
  const canAssignWidgets = await canAssignWidgetsInScope({
    rbac,
    userId: String(auth.sub),
    feature: FEATURE,
    scope: requestScope,
    acl,
  })
  if (!canAssignWidgets) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const widgets = await loadAllWidgets()
  return NextResponse.json({
    items: widgets.map((widget) => ({
      id: widget.metadata.id,
      title: widget.metadata.title,
      description: widget.metadata.description ?? null,
      defaultSize: widget.metadata.defaultSize ?? 'md',
      defaultEnabled: !!widget.metadata.defaultEnabled,
      defaultSettings: widget.metadata.defaultSettings ?? null,
      features: widget.metadata.features ?? [],
      moduleId: resolvePublicWidgetModuleId(widget),
      icon: widget.metadata.icon ?? null,
      loaderKey: widget.key,
      supportsRefresh: !!widget.metadata.supportsRefresh,
      hideCardHeader: !!widget.metadata.hideCardHeader,
      chromelessCard: !!widget.metadata.chromelessCard,
      visualization: widget.metadata.visualization ?? null,
    })),
  })
}

const widgetCatalogGetDoc: OpenApiMethodDoc = {
  summary: 'List available dashboard widgets',
  description: 'Returns the catalog of widgets that modules expose, including defaults and feature requirements.',
  tags: [dashboardsTag],
  responses: [
    { status: 200, description: 'Widgets available for assignment.', schema: dashboardWidgetCatalogSchema },
  ],
  errors: [
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Insufficient permissions to view widget catalog', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard widget catalog',
  methods: {
    GET: widgetCatalogGetDoc,
  },
}
