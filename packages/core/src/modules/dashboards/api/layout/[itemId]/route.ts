import { NextResponse } from 'next/server'
import { z } from 'zod'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { DashboardLayout } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardLayoutItemPatchSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import { normalizeLayoutState, serializeLayoutStateForStoredShape } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { assertOptimisticLock, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  dashboardsTag,
  dashboardsErrorSchema,
  dashboardsOkSchema,
  dashboardLayoutItemUpdateSchema,
} from '../../openapi'

const DEFAULT_SIZE = 'md'
const RESOURCE_KIND = 'dashboards.layout'

export const metadata = {
  PATCH: { requireAuth: true, requireFeatures: ['dashboards.configure'] },
}

function invalidPayloadResponse(error: z.ZodError) {
  return NextResponse.json({ error: 'Invalid payload', issues: error.issues }, { status: 400 })
}

export async function PATCH(req: Request, ctx: { params?: { itemId?: string } }) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const layoutItemId = ctx.params?.itemId
  if (!layoutItemId) return NextResponse.json({ error: 'Missing layout item id' }, { status: 400 })

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }
  const parsed = dashboardLayoutItemPatchSchema.safeParse({ ...(body as Record<string, unknown>), id: layoutItemId })
  if (!parsed.success) return invalidPayloadResponse(parsed.error)

  const container = await createRequestContainer()
  const { resolve } = container
  const em = resolve('em') as EntityManager
  const rbac = resolve('rbacService') as RbacService

  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope = {
    userId,
    tenantId: auth.tenantId ?? null,
    organizationId,
  }

  const canConfigure = await rbac.userHasAllFeatures(
    auth.sub,
    ['dashboards.configure'],
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!canConfigure) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      tenantId: scope.tenantId ?? '',
      organizationId: scope.organizationId,
      userId: auth.sub,
    },
    input: {
      resourceKind: RESOURCE_KIND,
      resourceId: layoutItemId,
      operation: 'update',
      mutationPayload: { id: layoutItemId, size: parsed.data.size, height: parsed.data.height, accent: parsed.data.accent, settings: parsed.data.settings },
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = dashboardLayoutItemPatchSchema.safeParse({ ...guardResult.modifiedPayload, id: parsed.data.id })
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }

  // Serialize legacy item edits with full-layout saves so both work from the latest saved views.
  const expected = readOptimisticLockExpected(req)
  const outcome = await em.transactional(async (tem) => {
    const layout = await tem.findOne(DashboardLayout, {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    if (!layout) {
      return NextResponse.json({ error: 'Layout not found' }, { status: 404 })
    }

    try {
      assertOptimisticLock({
        resourceKind: RESOURCE_KIND,
        resourceId: scope.userId,
        expected,
        current: layout.updatedAt ?? layout.createdAt ?? null,
      })
    } catch (error) {
      if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
      throw error
    }

    const layoutState = normalizeLayoutState(layout.layoutJson)
    const idx = layoutState.items.findIndex((item) => item.id === layoutItemId)
    const current = layoutState.items[idx]
    if (!current) {
      return NextResponse.json({ error: 'Layout item not found' }, { status: 404 })
    }
    const items = [...layoutState.items]
    items[idx] = {
      ...current,
      size: parsed.data.size ?? current.size ?? DEFAULT_SIZE,
      height: parsed.data.height ?? current.height,
      accent: parsed.data.accent ?? current.accent,
      settings: parsed.data.settings ?? current.settings,
    }
    layout.layoutJson = serializeLayoutStateForStoredShape(layout.layoutJson, { ...layoutState, items })
    layout.updatedAt = new Date()
    await tem.flush()
    return layout.updatedAt.toISOString()
  })
  if (outcome instanceof Response) return outcome

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true, updatedAt: outcome })
}

const layoutItemParamsSchema = z.object({
  itemId: z.string().uuid(),
})

const layoutItemPatchDoc: OpenApiMethodDoc = {
  summary: 'Update a dashboard layout item',
  description: 'Adjusts the size or settings for a single widget within the dashboard layout.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: dashboardLayoutItemUpdateSchema,
    description: 'Payload containing the new size or settings for the widget.',
  },
  responses: [
    { status: 200, description: 'Layout item updated.', schema: dashboardsOkSchema.safeExtend({ updatedAt: z.string() }) },
  ],
  errors: [
    { status: 400, description: 'Invalid payload or missing item id', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.configure feature', schema: dashboardsErrorSchema },
    { status: 404, description: 'Item not found', schema: dashboardsErrorSchema },
    { status: 409, description: 'The layout changed since it was loaded.', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Update dashboard layout item',
  pathParams: layoutItemParamsSchema,
  methods: {
    PATCH: layoutItemPatchDoc,
  },
}
