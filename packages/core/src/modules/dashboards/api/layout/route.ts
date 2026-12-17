import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DashboardLayout } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardLayoutSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolvePublicWidgetModuleId } from '@open-mercato/core/modules/dashboards/lib/publicWidgetModuleId'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createDashboardReadPresentation } from '@open-mercato/core/modules/dashboards/lib/readPresentation'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  dashboardsTag,
  dashboardsErrorSchema,
  dashboardsOkSchema,
  dashboardLayoutStateSchema,
} from '../openapi'

const DEFAULT_SIZE = 'md'
const RESOURCE_KIND = 'dashboards.layout'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view'] },
  PUT: { requireAuth: true, requireFeatures: ['dashboards.configure'] },
}

type LayoutScope = {
  userId: string
  tenantId: string | null
  organizationId: string | null
}

async function loadScopeLayout(em: any, scope: LayoutScope): Promise<DashboardLayout | null> {
  return await em.findOne(DashboardLayout, {
    userId: scope.userId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
}

function normalizeLayoutItems(items: any[]) {
  const list = Array.isArray(items) ? items : []
  const seenIds = new Set<string>()
  const sanitized = list
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      id: String(item.id),
      widgetId: String(item.widgetId),
      order: Number.isInteger(item.order) ? Number(item.order) : undefined,
      priority: Number.isInteger(item.priority) ? Number(item.priority) : undefined,
      size: typeof item.size === 'string' ? item.size : undefined,
      settings: item.settings,
    }))
    .filter((item) => {
      if (!item.id || !item.widgetId) return false
      if (seenIds.has(item.id)) return false
      seenIds.add(item.id)
      return true
    })
    .sort((a, b) => {
      const aOrder = a.order ?? a.priority ?? 0
      const bOrder = b.order ?? b.priority ?? 0
      return aOrder - bOrder
    })
    .map((item, idx) => ({ ...item, order: idx, priority: idx }))
  return sanitized
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  // Use a fresh fork to avoid carrying over pending entities from other operations
  const em = (container.resolve('em') as any).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as any
  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const scope: LayoutScope = {
    userId,
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
  }

  const effectiveFeatures = await rbac.getEffectiveFeatures(auth.sub, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const widgets = await loadAllWidgets()
  const allowedIds = await resolveAllowedWidgetIds(
    em,
    {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      features: effectiveFeatures,
      loadLegacyGrants: () => rbac.getGrantedFeatures(auth.sub, { tenantId: scope.tenantId, organizationId: scope.organizationId }),
      isSuperAdmin: false,
    },
    widgets,
  )
  const allowedWidgets = widgets.filter((w) => allowedIds.includes(w.metadata.id))

  // An empty widget registry means the module registry has not been populated yet
  // (a boot race), not that this app has no widgets. Every write below is derived
  // from it, so a read request must persist nothing until it recovers — otherwise a
  // restart-recoverable glitch is written into saved layouts for good (#5041).
  // Note this keys off the registry, not off `allowedIds`: a user whose allowlist is
  // legitimately empty on a healthy registry is still pruned and seeded as before.
  const hasRegisteredWidgets = widgets.length > 0

  let layout = await loadScopeLayout(em, scope)
  let items = layout ? normalizeLayoutItems(layout.layoutJson) : []
  let hasChanged = false

  if (!layout) {
    const defaults = allowedWidgets.filter((widget) => widget.metadata.defaultEnabled)
    items = defaults.map((widget, index) => ({
      id: randomUUID(),
      widgetId: widget.metadata.id,
      order: index,
      priority: index,
      size: widget.metadata.defaultSize ?? DEFAULT_SIZE,
      settings: widget.metadata.defaultSettings ?? undefined,
    }))
    if (hasRegisteredWidgets && !auth.isApiKey) {
      layout = em.create(DashboardLayout, {
        userId: scope.userId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        layoutJson: items,
      })
      em.persist(layout)
      hasChanged = true
    }
  } else if (hasRegisteredWidgets || auth.isApiKey) {
    const existingLayout = layout
    const filtered = items.filter((item) => allowedIds.includes(item.widgetId))
    if (filtered.length !== items.length) {
      hasChanged = true
      items = filtered
    }
    items = items.map((item, index) => (item.order !== index || item.priority !== index ? { ...item, order: index, priority: index } : item))
    if (
      existingLayout.layoutJson.length !== items.length ||
      items.some((item, idx) => existingLayout.layoutJson[idx]?.id !== item.id)
    ) {
      hasChanged = true
    }
    if (!auth.isApiKey) existingLayout.layoutJson = items
    layout = existingLayout
  }

  if (hasChanged && !auth.isApiKey) {
    await em.flush()
  }

  const canConfigure = authorizeFeatures(['dashboards.configure'], {
    grantedFeatures: effectiveFeatures,
  })

  const presentation = createDashboardReadPresentation()
  const user = await runWithSealedReadsKept(() => findOneWithDecryption(
    em,
    User,
    { id: scope.userId, deletedAt: null },
    undefined,
    { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null },
  ))
  const userName = presentation.text(user?.name)?.trim() ?? null
  const userEmail = presentation.text(user?.email)
  const userLabel = userName || userEmail || scope.userId

  const response = {
    layout: { items },
    allowedWidgetIds: allowedIds,
    canConfigure,
    ...(presentation.meta.degraded ? { meta: presentation.meta } : {}),
    context: {
      ...scope,
      userName,
      userEmail,
      userLabel,
    },
    widgets: allowedWidgets.map((widget) => ({
      id: widget.metadata.id,
      title: widget.metadata.title,
      description: widget.metadata.description ?? null,
      defaultSize: widget.metadata.defaultSize ?? DEFAULT_SIZE,
      defaultEnabled: !!widget.metadata.defaultEnabled,
      defaultSettings: widget.metadata.defaultSettings ?? null,
      features: widget.metadata.features ?? [],
      moduleId: resolvePublicWidgetModuleId(widget),
      icon: widget.metadata.icon ?? null,
      loaderKey: widget.key,
      supportsRefresh: !!widget.metadata.supportsRefresh,
    })),
  }

  return NextResponse.json(response)
}

function invalidPayloadResponse(error: ZodError) {
  return NextResponse.json({ error: 'Invalid layout payload', issues: error.issues }, { status: 400 })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = dashboardLayoutSchema.safeParse(body)
  if (!parsed.success) return invalidPayloadResponse(parsed.error)

  const container = await createRequestContainer()
  const { resolve } = container
  const em = (resolve('em') as any).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = resolve('rbacService') as any

  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const scope: LayoutScope = {
    userId,
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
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
      resourceId: scope.userId,
      operation: 'update',
      mutationPayload: { items: parsed.data.items },
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }
  if (guardResult.modifiedPayload) {
    const updated = dashboardLayoutSchema.safeParse(guardResult.modifiedPayload)
    if (!updated.success) return invalidPayloadResponse(updated.error)
    parsed.data = updated.data
  }

  const widgets = await loadAllWidgets()
  // The allowlist below is derived from the registry, and this handler persists the
  // filtered result unconditionally. An empty registry — the boot race behind #5041 —
  // would drop every submitted item and save `[]` while answering `{ ok: true }`, so a
  // stale tab reordering a widget could erase the layout it just rendered. Fail the
  // write instead: the save is explicit, so the client must learn it did not happen
  // and retry, rather than be told a wipe succeeded.
  if (widgets.length === 0) {
    return NextResponse.json({ error: 'Widget registry unavailable' }, { status: 503 })
  }
  const effectiveFeatures = await rbac.getEffectiveFeatures(auth.sub, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const allowedIds = await resolveAllowedWidgetIds(
    em,
    {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      features: effectiveFeatures,
      loadLegacyGrants: () => rbac.getGrantedFeatures(auth.sub, { tenantId: scope.tenantId, organizationId: scope.organizationId }),
      isSuperAdmin: false,
    },
    widgets,
  )
  const allowedSet = new Set(allowedIds)

  const payloadItems = parsed.data.items
  const sanitized = payloadItems
    .map((item, index) => ({
      id: item.id,
      widgetId: item.widgetId,
      order: index,
      priority: index,
      size: item.size ?? DEFAULT_SIZE,
      settings: item.settings,
    }))
    .filter((item) => allowedSet.has(item.widgetId))

  const uniqueIds = new Set(sanitized.map((item) => item.id))
  if (uniqueIds.size !== sanitized.length) {
    return NextResponse.json({ error: 'Layout item IDs must be unique' }, { status: 400 })
  }

  let layout = await loadScopeLayout(em, scope)
  if (!layout) {
    layout = em.create(DashboardLayout, {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      layoutJson: sanitized,
    })
    em.persist(layout)
  } else {
    layout.layoutJson = sanitized
  }
  await em.flush()

  await guardResult.runAfterSuccess()

  return NextResponse.json({ ok: true })
}

const layoutGetDoc: OpenApiMethodDoc = {
  summary: 'Load the current dashboard layout',
  description: 'Returns the saved widget layout together with the widgets the current user is allowed to place.',
  tags: [dashboardsTag],
  responses: [
    {
      status: 200,
      description: 'Current dashboard layout and available widgets.',
      schema: dashboardLayoutStateSchema,
    },
  ],
  errors: [
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'No user binding in the authenticated scope', schema: dashboardsErrorSchema },
  ],
}

const layoutPutDoc: OpenApiMethodDoc = {
  summary: 'Persist dashboard layout changes',
  description: 'Saves the provided widget ordering, sizes, and settings for the current user.',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: dashboardLayoutSchema,
    description: 'List of dashboard widgets with ordering, sizing, and settings.',
  },
  responses: [
    { status: 200, description: 'Layout updated successfully.', schema: dashboardsOkSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid layout payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.configure feature', schema: dashboardsErrorSchema },
    { status: 503, description: 'Widget registry unavailable — the layout was not saved', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Manage personal dashboard layout',
  methods: {
    GET: layoutGetDoc,
    PUT: layoutPutDoc,
  },
}
