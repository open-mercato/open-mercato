import { assertOptimisticLock, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { getAllAnalyticsAttentionRules } from '@open-mercato/shared/modules/analytics'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveDashboardOrganization } from '../../../lib/layoutScope'
import { DashboardAttentionState } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardAttentionStateSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { dashboardsErrorSchema, dashboardsTag } from '../../openapi'
import { dashboardsErrorResponse } from '../../../lib/apiErrors'

const RESOURCE_KIND = 'dashboards.attentionStates'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['dashboards.view'] },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  const tenantId = auth.tenantId ?? null
  if (!tenantId) return await dashboardsErrorResponse('dashboards.errors.tenant_required', 'Tenant context is required', 400)

  const body = await readJsonSafe(req, null)
  const parsed = dashboardAttentionStateSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: parsed.error.issues })
  }

  const container = await createRequestContainer()
  // Flush the attention change independently of any dashboard layout edits.
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: { tenantId, organizationId, userId: auth.sub },
    input: {
      resourceKind: RESOURCE_KIND,
      resourceId: parsed.data.ruleId,
      operation: 'update',
      mutationPayload: parsed.data,
    },
  })
  if (!guardResult.ok) return guardResult.response
  if (guardResult.modifiedPayload) {
    const updated = dashboardAttentionStateSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) {
      return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid request payload', 400, { issues: updated.error.issues })
    }
    parsed.data = updated.data
  }
  if (!getAllAnalyticsAttentionRules().some((rule) => rule.id === parsed.data.ruleId)) {
    return await dashboardsErrorResponse('dashboards.errors.attention_rule_not_found', 'Unknown attention rule', 404)
  }

  let updatedAt: string | null
  try {
    updatedAt = await em.transactional(async (transaction) => {
      const scope = { userId, ruleId: parsed.data.ruleId, tenantId, organizationId }
      await transaction.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
        JSON.stringify([RESOURCE_KIND, tenantId, organizationId, userId, parsed.data.ruleId]),
      ])
      const existing = await findOneWithDecryption(transaction, DashboardAttentionState, scope,
        { refresh: true }, { tenantId, organizationId })
      assertOptimisticLock({
        resourceKind: RESOURCE_KIND,
        resourceId: parsed.data.ruleId,
        expected: readOptimisticLockExpected(req),
        current: existing?.updatedAt ?? existing?.createdAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      })
      if (parsed.data.action === 'restore') {
        if (existing) transaction.remove(existing)
        await transaction.flush()
        return null
      }
      const previousVersion = existing?.updatedAt ?? existing?.createdAt
      const version = new Date(Math.max(Date.now(), previousVersion ? previousVersion.getTime() + 1 : 0))
      const row = existing ?? transaction.create(DashboardAttentionState, {
        ...scope,
        state: parsed.data.action === 'snooze' ? 'snoozed' : 'dismissed',
        countAtState: 0,
        createdAt: version,
      })
      row.updatedAt = version
      if (parsed.data.action === 'snooze') {
        row.state = 'snoozed'
        row.snoozedUntil = new Date(Date.now() + parsed.data.hours * 3_600_000)
      } else {
        row.state = 'dismissed'
        row.snoozedUntil = null
        row.countAtState = parsed.data.count
      }
      transaction.persist(row)
      await transaction.flush()
      return row.updatedAt.toISOString()
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    throw error
  }

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true, updatedAt })
}

const attentionStatePostDoc: OpenApiMethodDoc = {
  summary: 'Snooze, dismiss or restore a dashboard attention item',
  description:
    'Stores the caller-private state of one attention rule. Snoozed items return after the given hours; dismissed items return when the count grows past the dismissed value.',
  tags: [dashboardsTag],
  requestBody: { contentType: 'application/json', schema: dashboardAttentionStateSchema },
  responses: [{ status: 200, description: 'State stored.', schema: z.object({ ok: z.literal(true), updatedAt: z.string().datetime().nullable() }) }],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.view feature', schema: dashboardsErrorSchema },
    { status: 404, description: 'Unknown attention rule', schema: dashboardsErrorSchema },
    { status: 409, description: 'Attention state changed; refresh before retrying', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard attention item state',
  methods: { POST: attentionStatePostDoc },
}
