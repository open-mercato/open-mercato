import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAllAnalyticsAttentionRules } from '@open-mercato/shared/modules/analytics'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { DashboardAttentionState } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardsErrorSchema, dashboardsTag } from '../openapi'
import { evaluateAttention } from '../../lib/attention'
import { buildCrudErrorResponse, isUnresolvedScopeSentinel, resolveAuthorizedMultiOrgScope } from '../../lib/authorizedOrgScope'
import { createDashboardDataReader } from '../../lib/dashboardDataReader'
import { dashboardsErrorResponse, reportDashboardsError } from '../../lib/apiErrors'

const logger = createLogger('dashboards').child({ component: 'attention-api' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view'] },
}

const attentionItemSchema = z.object({
  id: z.string(),
  labelKey: z.string(),
  labelFallback: z.string(),
  severity: z.enum(['high', 'medium', 'low']),
  count: z.number(),
  href: z.string(),
  updatedAt: z.string().datetime().nullable().optional(),
})

const attentionResponseSchema = z.object({
  items: z.array(attentionItemSchema),
  hiddenCount: z.number(),
})

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  const tenantId = auth.tenantId ?? null
  if (!tenantId) return await dashboardsErrorResponse('dashboards.errors.tenant_required', 'Tenant context is required', 400)

  const container = await createRequestContainer()
  // Isolate concurrent widget reads from the request identity map.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const orgScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  let resolved
  try {
    const translate = (!orgScope || orgScope.selectionRejected || isUnresolvedScopeSentinel(orgScope))
      ? (await resolveTranslations()).translate
      : undefined
    resolved = resolveAuthorizedMultiOrgScope({
      scope: orgScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'empty',
    })
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }
  const organizationId = resolved.selectedOrganizationId
  const resolvedTenantId = resolved.tenantId
  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  try {
    const reader = await createDashboardDataReader(req, container, em, resolved.scopedAuth, resolvedTenantId, resolved.organizationScope)
    const states = await findWithDecryption(
      em,
      DashboardAttentionState,
      { userId, tenantId: resolvedTenantId, organizationId },
      {},
      { tenantId: resolvedTenantId, organizationId },
    )
    const result = await evaluateAttention({
      rules: getAllAnalyticsAttentionRules(),
      canRead: async (rule) => Boolean(await reader.forEntity(rule.entityId, rule.requiredFeatures)),
      authorize: async (request, rule) => {
        const entity = await reader.forEntity(rule.entityId, rule.requiredFeatures)
        const intercepted = await entity?.authorize(request)
        return intercepted?.ok ? intercepted.request : null
      },
      fetchCount: async (request, rule) => {
        const entity = await reader.forEntity(rule.entityId, rule.requiredFeatures)
        if (!entity) throw new Error('Missing authorized attention entity')
        return entity.service.fetchWidgetData(request)
      },
      states: states.map((state) => ({
        ruleId: state.ruleId,
        state: state.state,
        snoozedUntil: state.snoozedUntil ?? null,
        countAtState: state.countAtState,
        updatedAt: state.updatedAt ?? state.createdAt,
      })),
    })
    return NextResponse.json(result)
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    logger.error('Dashboard attention request failed', { err })
    reportDashboardsError(err, 'attention.failed')
    return await dashboardsErrorResponse('api.errors.internalMessage', 'An error occurred while processing your request', 500)
  }
}

const attentionGetDoc: OpenApiMethodDoc = {
  summary: 'List dashboard items that need attention',
  description:
    'Evaluates the declarative attention rules modules publish in analytics.ts as scoped record counts and returns the non-empty ones the caller may read, minus items the caller snoozed or dismissed.',
  tags: [dashboardsTag],
  responses: [{ status: 200, description: 'Attention items.', schema: attentionResponseSchema }],
  errors: [
    { status: 400, description: 'Tenant context is required', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.view feature', schema: dashboardsErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: dashboardsErrorSchema },
    { status: 500, description: 'Internal server error', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard attention queue',
  methods: { GET: attentionGetDoc },
}
