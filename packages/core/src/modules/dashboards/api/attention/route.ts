import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getAllAnalyticsAttentionRules } from '@open-mercato/shared/modules/analytics'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { DashboardAttentionState } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardsErrorSchema, dashboardsTag } from '../openapi'
import { evaluateAttention } from '../../lib/attention'
import { runWidgetDataBeforeInterceptors } from '../../lib/widgetDataInterceptors'
import type { AnalyticsRegistry } from '../../services/analyticsRegistry'
import { createWidgetDataService } from '../../services/widgetDataService'
import { dashboardsErrorResponse, reportDashboardsError } from '../../lib/apiErrors'

const logger = createLogger('dashboards').child({ component: 'attention-api' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view'] },
}

type RbacFeatureService = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string; organizationId?: string | null },
  ) => Promise<boolean>
  getGrantedFeatures: (userId: string, scope: { tenantId: string; organizationId?: string | null }) => Promise<string[]>
}

const attentionItemSchema = z.object({
  id: z.string(),
  labelKey: z.string(),
  labelFallback: z.string(),
  severity: z.enum(['high', 'medium', 'low']),
  count: z.number(),
  href: z.string(),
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
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')
  const rbacService = container.resolve<RbacFeatureService>('rbacService')
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const orgScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const { organizationIds, rbacOrganizationId } = resolveOrganizationScopeFilter(orgScope, auth)
  const cache = container.resolve<CacheStrategy>('cache')
  const widgetDataService = createWidgetDataService(em, { tenantId, organizationIds }, analyticsRegistry, cache)
  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  const organizationId = rbacOrganizationId
  const rbacScope = { tenantId, organizationId }

  try {
    const userFeatures = await rbacService.getGrantedFeatures(auth.sub, rbacScope)
    const states = await findWithDecryption(
      em,
      DashboardAttentionState,
      { userId, tenantId, organizationId },
      {},
      { tenantId, organizationId },
    )
    const result = await evaluateAttention({
      rules: getAllAnalyticsAttentionRules(),
      fetchCount: (request) => widgetDataService.fetchWidgetData(request),
      authorize: async (request) => {
        const intercepted = await runWidgetDataBeforeInterceptors(req, structuredClone(request), {
          em,
          container,
          userId: auth.sub,
          tenantId,
          organizationId: organizationId ?? '',
          organizationIds: organizationIds ?? null,
          auth,
          userFeatures,
        })
        return intercepted.ok ? intercepted.request : null
      },
      canRead: async (rule) => {
        const entityFeatures = analyticsRegistry.getRequiredFeatures(rule.entityId)
        if (entityFeatures === null) return false
        const features = [...entityFeatures, ...(rule.requiredFeatures ?? [])]
        if (features.length === 0) return true
        return rbacService.userHasAllFeatures(auth.sub, features, rbacScope)
      },
      states: states.map((state) => ({
        ruleId: state.ruleId,
        state: state.state,
        snoozedUntil: state.snoozedUntil ?? null,
        countAtState: state.countAtState,
      })),
    })
    return NextResponse.json(result)
  } catch (err) {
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
    { status: 500, description: 'Internal server error', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard attention queue',
  methods: { GET: attentionGetDoc },
}
