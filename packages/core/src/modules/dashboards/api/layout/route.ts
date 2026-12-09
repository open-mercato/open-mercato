import { NextResponse } from 'next/server'
import { normalizeBlockQuery, normalizePersonalViewFilters } from '@open-mercato/shared/modules/dashboard/blockQuery'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DashboardLayout, DashboardViewShare } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardLayoutSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import { normalizeLayoutState, normalizeStarterViews, resolveHomeDefault, serializeLayoutStateForStoredShape, type DashboardLayoutState } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import {
  CRM_DEFAULT_VIEW_KEY,
  applyCrmDefaultView,
  buildCrmDefaultView,
  canSeeCrmDefaultView,
  isUntouchedLayout,
  markCrmDefaultViewConsidered,
} from '@open-mercato/core/modules/dashboards/lib/defaultViews'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  runCrudMutationGuardAfterSuccess,
  validateCrudMutationGuard,
} from '@open-mercato/shared/lib/crud/mutation-guard'
import { assertOptimisticLock, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { DashboardLayoutItem } from '@open-mercato/shared/modules/dashboard/widgets'
import {
  dashboardsTag,
  dashboardsErrorSchema,
  dashboardLayoutUpdateResponseSchema,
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

async function loadScopeLayout(em: EntityManager, scope: LayoutScope): Promise<DashboardLayout | null> {
  return await em.findOne(DashboardLayout, {
    userId: scope.userId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  })
}

function haveLayoutItemsChanged(previous: DashboardLayoutItem[], next: DashboardLayoutItem[]): boolean {
  if (previous.length !== next.length) return true
  return next.some((item, index) => {
    const previousItem = previous[index]
    if (!previousItem) return true
    return (
      previousItem.id !== item.id ||
      previousItem.widgetId !== item.widgetId ||
      previousItem.order !== item.order ||
      previousItem.priority !== item.priority ||
      previousItem.size !== item.size ||
      previousItem.settings !== item.settings
    )
  })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  // Use a fresh fork to avoid carrying over pending entities from other operations
  const em = (container.resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = container.resolve('rbacService') as RbacService
  const url = new URL(req.url)

  const scope: LayoutScope = {
    userId: String(auth.sub),
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
  }

  const effectiveFeatures = await rbac.getEffectiveFeatures(scope.userId, {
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
  const layoutState: DashboardLayoutState = layout ? normalizeLayoutState(layout.layoutJson) : { items: [] }
  const allowedIdSet = new Set(allowedIds)
  // Drop widgets the caller may no longer see from saved presets too (reindexed), so a
  // preset can never resurrect a forbidden widget when switched to.
  const presets = layoutState.presets?.map((preset) => ({
    ...preset,
    items: preset.items
      .filter((item) => allowedIdSet.has(item.widgetId))
      .map((item, index) => ({ ...item, order: index, priority: index })),
  }))
  const activePresetId = presets?.some((preset) => preset.id === layoutState.activePresetId) ? layoutState.activePresetId : undefined
  const homeDefault = resolveHomeDefault(layoutState.homeDefault, presets)
  let state: DashboardLayoutState = {
    items: layoutState.items,
    ...(layoutState.preferences ? { preferences: layoutState.preferences } : {}),
    ...(presets ? { presets } : {}),
    ...(activePresetId ? { activePresetId } : {}),
    ...(homeDefault ? { homeDefault } : {}),
    ...(layoutState.starterViews ? { starterViews: layoutState.starterViews } : {}),
  }
  let hasChanged = false

  // The CRM view is offered once per layout, to a caller who can see deals: a new layout starts
  // with it, a layout the user never changed gets it in front, any other layout is only marked.
  const viewAccess = { allowedWidgetIds: allowedIdSet, grantedFeatures: effectiveFeatures }
  const offerCrmView = hasRegisteredWidgets
    && !state.starterViews?.includes(CRM_DEFAULT_VIEW_KEY)
    && canSeeCrmDefaultView(viewAccess)
  const translate = offerCrmView ? (await resolveTranslations()).translate : null
  const crmView = translate ? buildCrmDefaultView(viewAccess, translate) : null

  if (!layout) {
    if (crmView) {
      state = applyCrmDefaultView(state, crmView, '')
    } else {
      const defaults = allowedWidgets.filter((widget) => widget.metadata.defaultEnabled)
      state = {
        items: defaults.map((widget, index) => ({
          id: randomUUID(),
          widgetId: widget.metadata.id,
          order: index,
          priority: index,
          size: widget.metadata.defaultSize ?? DEFAULT_SIZE,
          settings: widget.metadata.defaultSettings ?? undefined,
        })),
      }
    }
    if (hasRegisteredWidgets) {
      layout = em.create(DashboardLayout, {
        userId: scope.userId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        layoutJson: serializeLayoutStateForStoredShape([], state),
        createdAt: new Date(),
      })
      em.persist(layout)
      hasChanged = true
    }
  } else if (hasRegisteredWidgets) {
    const existingLayout = layout
    const originalItems = layoutState.items
    let items = state.items
    const filtered = items.filter((item) => allowedIds.includes(item.widgetId))
    if (filtered.length !== items.length) {
      hasChanged = true
      items = filtered
    }
    items = items.map((item, index) => (item.order !== index || item.priority !== index ? { ...item, order: index, priority: index } : item))
    if (haveLayoutItemsChanged(originalItems, items)) {
      hasChanged = true
    }
    state = { ...state, items }
    if (crmView && translate) {
      const untouched = isUntouchedLayout(state, widgets.map((widget) => ({
        id: widget.metadata.id,
        defaultEnabled: !!widget.metadata.defaultEnabled,
        defaultSize: widget.metadata.defaultSize ?? null,
        defaultSettings: widget.metadata.defaultSettings ?? null,
      })))
      state = untouched
        ? applyCrmDefaultView(state, crmView, translate('dashboards.defaultViews.previousName', 'My dashboard'))
        : markCrmDefaultViewConsidered(state)
      hasChanged = true
    }
    existingLayout.layoutJson = serializeLayoutStateForStoredShape(existingLayout.layoutJson, state)
    layout = existingLayout
  }

  if (hasChanged) {
    await em.flush()
  }

  const canConfigure = authorizeFeatures(['dashboards.configure'], {
    grantedFeatures: effectiveFeatures,
  })

  let userEmail: string | null = null
  let userName: string | null = null
  let userLabel: string | null = null
  const user = await findOneWithDecryption(
    em,
    User,
    { id: scope.userId, deletedAt: null },
    undefined,
    { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null },
  )
  if (user) {
    userName = user.name?.trim() ?? null
    userEmail = user.email ?? null
    userLabel = (userName && userName.length > 0 ? userName : userEmail) ?? null
  }
  if (!userLabel) {
    userLabel = scope.userId
  }

  const response = {
    updatedAt: layout?.updatedAt ? layout.updatedAt.toISOString() : null,
    layout: {
      items: state.items,
      ...(state.preferences ? { preferences: state.preferences } : {}),
      ...(state.presets ? { presets: state.presets } : {}),
      ...(state.activePresetId ? { activePresetId: state.activePresetId } : {}),
      ...(state.homeDefault ? { homeDefault: state.homeDefault } : {}),
    },
    allowedWidgetIds: allowedIds,
    canConfigure,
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
      moduleId: widget.moduleId,
      icon: widget.metadata.icon ?? null,
      loaderKey: widget.key,
      supportsRefresh: !!widget.metadata.supportsRefresh,
      visualization: widget.metadata.visualization ?? null,
    })),
  }

  return NextResponse.json(response)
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
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid layout payload', issues: parsed.error.issues }, { status: 400 })
  }

  const container = await createRequestContainer()
  const { resolve } = container
  const em = (resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = resolve('rbacService') as RbacService

  const scope: LayoutScope = {
    userId: String(auth.sub),
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
  }

  const canConfigure = await rbac.userHasAllFeatures(
    scope.userId,
    ['dashboards.configure'],
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!canConfigure) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const guardResult = await validateCrudMutationGuard(container, {
    tenantId: scope.tenantId ?? '',
    organizationId: scope.organizationId,
    userId: scope.userId,
    resourceKind: RESOURCE_KIND,
    resourceId: scope.userId,
    operation: 'update',
    requestMethod: req.method,
    requestHeaders: req.headers,
    mutationPayload: { items: parsed.data.items, preferences: parsed.data.preferences },
  })
  if (guardResult && !guardResult.ok) {
    return NextResponse.json(guardResult.body, { status: guardResult.status })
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
  const effectiveFeatures = await rbac.getEffectiveFeatures(scope.userId, {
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
      height: item.height,
      accent: item.accent,
      settings: item.settings,
      query: normalizeBlockQuery(item.query),
    }))
    .filter((item) => allowedSet.has(item.widgetId))

  const uniqueIds = new Set(sanitized.map((item) => item.id))
  if (uniqueIds.size !== sanitized.length) {
    return NextResponse.json({ error: 'Layout item IDs must be unique' }, { status: 400 })
  }

  const sanitizePresetItems = (rawItems: typeof payloadItems) =>
    rawItems
      .map((item, index) => ({ id: item.id, widgetId: item.widgetId, order: index, priority: index, size: item.size ?? DEFAULT_SIZE, height: item.height, accent: item.accent, settings: item.settings, query: normalizeBlockQuery(item.query) }))
      .filter((item) => allowedSet.has(item.widgetId))

  const sanitizedPresets = parsed.data.presets?.map((preset) => ({
    id: preset.id,
    name: preset.name,
    items: sanitizePresetItems(preset.items),
    ...(preset.preferences ? { preferences: preset.preferences } : {}),
  }))
  for (const preset of sanitizedPresets ?? []) {
    if (new Set(preset.items.map((item) => item.id)).size !== preset.items.length) {
      return NextResponse.json({ error: 'Preset item IDs must be unique' }, { status: 400 })
    }
  }
  const activePresetId = sanitizedPresets?.some((preset) => preset.id === parsed.data.activePresetId) ? parsed.data.activePresetId : undefined
  const homeDefault = resolveHomeDefault(parsed.data.homeDefault, sanitizedPresets)

  let layout = await loadScopeLayout(em, scope)
  // The whole layout (every saved view) is written at once, so a tab holding an older copy must not
  // replace edits made elsewhere: the client sends the version it loaded and a mismatch answers 409.
  try {
    assertOptimisticLock({
      resourceKind: RESOURCE_KIND,
      resourceId: scope.userId,
      expected: readOptimisticLockExpected(req),
      current: layout?.updatedAt ?? null,
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  // A client that does not know about saved views sends no `presets` key at all. That must leave the
  // stored views alone instead of erasing them; an explicit list, also an empty one, replaces them.
  const previousJson = (layout?.layoutJson && typeof layout.layoutJson === 'object' ? layout.layoutJson : {}) as Record<string, unknown>
  const previousPresets = Array.isArray(previousJson.presets) ? (previousJson.presets as Array<{ id?: unknown }>) : []
  const viewsUntouched = parsed.data.presets === undefined
  type StoredPresets = NonNullable<typeof sanitizedPresets>
  // The same holds for the user's personal filter sets of shared views: a client that sends
  // preferences without them (or no preferences) leaves the stored sets alone.
  const previousPreferences = (previousJson.preferences && typeof previousJson.preferences === 'object' ? previousJson.preferences : {}) as Record<string, unknown>
  const keptViewFilters = parsed.data.preferences?.viewFilters === undefined ? normalizePersonalViewFilters(previousPreferences.viewFilters) : undefined
  const storedPreferences = parsed.data.preferences || keptViewFilters !== undefined
    ? { ...(parsed.data.preferences ?? {}), ...(keptViewFilters !== undefined ? { viewFilters: keptViewFilters } : {}) }
    : undefined
  // Which starter views the layout was already offered is server bookkeeping the client never
  // sends, so every save carries it over.
  const starterViews = normalizeStarterViews(previousJson.starterViews)
  const storedLayout = viewsUntouched
    ? {
        items: sanitized,
        ...(storedPreferences ? { preferences: storedPreferences } : {}),
        ...(previousPresets.length > 0 ? { presets: previousJson.presets as StoredPresets } : {}),
        ...(typeof previousJson.activePresetId === 'string' ? { activePresetId: previousJson.activePresetId } : {}),
        ...(typeof previousJson.homeDefault === 'string' ? { homeDefault: previousJson.homeDefault } : {}),
        ...(starterViews ? { starterViews } : {}),
      }
    : {
        items: sanitized,
        ...(storedPreferences ? { preferences: storedPreferences } : {}),
        ...(sanitizedPresets && sanitizedPresets.length > 0 ? { presets: sanitizedPresets } : {}),
        ...(activePresetId ? { activePresetId } : {}),
        ...(homeDefault ? { homeDefault } : {}),
        ...(starterViews ? { starterViews } : {}),
      }

  // Shares and hide markers of a view that is being deleted go with it. Read before any change is made
  // to the layout row, so no query runs between a mutation and the flush.
  const keptIds = new Set((sanitizedPresets ?? []).map((preset) => preset.id))
  const removedPresetIds = viewsUntouched
    ? []
    : previousPresets.map((preset) => preset.id).filter((id): id is string => typeof id === 'string' && !keptIds.has(id))
  const orphanShares = removedPresetIds.length > 0
    ? await em.find(DashboardViewShare, {
        ownerUserId: scope.userId,
        presetId: { $in: removedPresetIds },
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
    : []
  for (const share of orphanShares ?? []) em.remove(share)

  if (!layout) {
    layout = em.create(DashboardLayout, {
      userId: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      layoutJson: storedLayout,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(layout)
  } else {
    layout.layoutJson = storedLayout
    layout.updatedAt = new Date()
  }
  await em.flush()

  if (guardResult?.ok && guardResult.shouldRunAfterSuccess) {
    await runCrudMutationGuardAfterSuccess(container, {
      tenantId: scope.tenantId ?? '',
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: RESOURCE_KIND,
      resourceId: scope.userId,
      operation: 'update',
      requestMethod: req.method,
      requestHeaders: req.headers,
      metadata: guardResult.metadata ?? null,
    })
  }

  return NextResponse.json({
    ok: true,
    updatedAt: layout.updatedAt ? layout.updatedAt.toISOString() : null,
    ...(parsed.data.preferences ? { preferences: parsed.data.preferences } : {}),
    ...(sanitizedPresets && sanitizedPresets.length > 0 ? { presets: sanitizedPresets } : {}),
    ...(activePresetId ? { activePresetId } : {}),
    ...(homeDefault ? { homeDefault } : {}),
  })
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
    { status: 200, description: 'Layout updated successfully.', schema: dashboardLayoutUpdateResponseSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid layout payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.configure feature', schema: dashboardsErrorSchema },
    { status: 409, description: 'The layout changed since it was loaded (optimistic lock); reload before saving', schema: dashboardsErrorSchema },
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
