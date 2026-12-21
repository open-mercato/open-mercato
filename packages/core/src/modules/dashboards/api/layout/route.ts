import type { ZodError } from 'zod'
import { NextResponse } from 'next/server'
import { normalizeBlockQuery } from '@open-mercato/shared/modules/dashboard/blockQuery'
import { randomUUID } from 'node:crypto'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { DashboardLayout, DashboardViewShare } from '@open-mercato/core/modules/dashboards/data/entities'
import { dashboardLayoutSchema } from '@open-mercato/core/modules/dashboards/data/validators'
import { loadAllWidgets } from '@open-mercato/core/modules/dashboards/lib/widgets'
import { resolvePublicWidgetModuleId } from '@open-mercato/core/modules/dashboards/lib/publicWidgetModuleId'
import { resolveAllowedWidgetIds } from '@open-mercato/core/modules/dashboards/lib/access'
import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import { normalizeLayoutState, resolveHomeDefault, serializeLayoutStateForStoredShape, type DashboardLayoutState } from '@open-mercato/core/modules/dashboards/lib/layoutState'
import {
  applyStarterView,
  buildStarterView,
  canSeeStarterView,
  isUntouchedLayout,
  listStarterViews,
  markStarterViewsConsidered,
} from '@open-mercato/core/modules/dashboards/lib/defaultViews'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { assertOptimisticLock, buildOptimisticLockConflictBody, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createDashboardReadPresentation } from '@open-mercato/core/modules/dashboards/lib/readPresentation'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveUserDataSubject } from '@open-mercato/core/modules/auth/lib/userDataSubject'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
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

// Older layouts created by GET have no updatedAt until the first edit.
function layoutVersion(layout: DashboardLayout | null): Date | null {
  return layout?.updatedAt ?? layout?.createdAt ?? null
}

async function loadScopeLayout(em: EntityManager, scope: LayoutScope, options?: { lock?: boolean }): Promise<DashboardLayout | null> {
  const where = {
    userId: scope.userId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  }
  if (!options?.lock) return await em.findOne(DashboardLayout, where)
  const lock = { lockMode: LockMode.PESSIMISTIC_WRITE } as const
  const row = await em.findOne(DashboardLayout, where, lock)
  if (row || (scope.tenantId && scope.organizationId)) return row
  // PostgreSQL permits duplicate NULLs in the layout's composite unique key.
  // For a first visit in an all-organizations scope, serialize creation on the owner.
  await findOneWithDecryption(em, User, { id: scope.userId, deletedAt: null },
    { ...lock, fields: ['id'] }, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  return await em.findOne(DashboardLayout, where, lock)
}

type SavedLayoutOutcome = {
  layout: DashboardLayout
  storedPreferences: DashboardLayoutState['preferences'] | undefined
  sanitizedPresets: DashboardLayoutState['presets'] | undefined
  activePresetId: string | undefined
  homeDefault: DashboardLayoutState['homeDefault'] | undefined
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
  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope: LayoutScope = {
    userId,
    tenantId: auth.tenantId ?? null,
    organizationId,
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

  const allowedIdSet = new Set(allowedIds)
  const prepareLayout = async (layout: DashboardLayout | null) => {
    const layoutState: DashboardLayoutState = layout ? normalizeLayoutState(layout.layoutJson) : { items: [] }
    // Drop widgets the caller may no longer see from saved presets too (reindexed), so a
    // preset can never resurrect a forbidden widget when switched to.
    const presets = !hasRegisteredWidgets && !auth.isApiKey ? layoutState.presets : layoutState.presets?.map((preset) => ({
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

    // A starter view a module ships is offered once per layout, to a caller who can see it: a new
    // layout starts with it, a layout the user never changed gets it in front, any other layout is
    // only marked. With several pending views the first one opens; all of them count as offered.
    const viewAccess = { allowedWidgetIds: allowedIdSet, grantedFeatures: effectiveFeatures }
    const pendingViews = hasRegisteredWidgets && !auth.isApiKey
      ? listStarterViews().filter((view) => !state.starterViews?.includes(view.id) && canSeeStarterView(view, viewAccess))
      : []
    const pendingViewIds = pendingViews.map((view) => view.id)
    const translate = pendingViews.length > 0 ? (await resolveTranslations()).translate : null
    const starterView = translate ? buildStarterView(pendingViews[0], viewAccess, translate) : null

    if (!layout) {
      if (starterView) {
        state = applyStarterView(state, starterView, pendingViewIds, '')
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
      hasChanged = hasRegisteredWidgets && !auth.isApiKey
    } else if (hasRegisteredWidgets || auth.isApiKey) {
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
      if (starterView && translate) {
        const untouched = isUntouchedLayout(state, widgets.map((widget) => ({
          id: widget.metadata.id,
          defaultEnabled: !!widget.metadata.defaultEnabled,
          defaultSize: widget.metadata.defaultSize ?? null,
          defaultSettings: widget.metadata.defaultSettings ?? null,
        })))
        state = untouched
          ? applyStarterView(state, starterView, pendingViewIds, translate('dashboards.defaultViews.previousName', 'My dashboard'))
          : markStarterViewsConsidered(state, pendingViewIds)
        hasChanged = true
      }
    }
    return { state, hasChanged }
  }

  // The common case is read-only. Only initialization, pruning and new starter
  // views need a lock. Derive those changes again from the locked row so that a
  // concurrent save cannot be overwritten by the original GET snapshot.
  let layout = await loadScopeLayout(em, scope)
  const initial = await prepareLayout(layout)
  let state = initial.state
  if (initial.hasChanged && !auth.isApiKey) {
    try {
      const current = await em.transactional(async (tem) => {
        let row = await loadScopeLayout(tem, scope, { lock: true })
        const prepared = !row && !layout ? initial : await prepareLayout(row)
        if (!prepared.hasChanged) return { layout: row, state: prepared.state }
        const now = new Date()
        if (!row) {
          row = tem.create(DashboardLayout, {
            ...scope,
            layoutJson: serializeLayoutStateForStoredShape([], prepared.state),
            createdAt: now,
            updatedAt: now,
          })
          tem.persist(row)
        } else {
          row.layoutJson = serializeLayoutStateForStoredShape(row.layoutJson, prepared.state)
          row.updatedAt = now
        }
        await tem.flush()
        return { layout: row, state: prepared.state }
      }, { clear: true })
      layout = current.layout
      state = current.state
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      // Two first visits may both see no row. Read the winner outside the failed transaction.
      const winner = await loadScopeLayout(em.fork({ clear: true }), scope)
      if (!winner) throw error
      layout = winner
      state = (await prepareLayout(winner)).state
    }
  }

  const canConfigure = hasRegisteredWidgets && authorizeFeatures(['dashboards.configure'], {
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
    updatedAt: layoutVersion(layout)?.toISOString() ?? null,
    layout: {
      items: state.items,
      ...(state.preferences ? { preferences: state.preferences } : {}),
      ...(state.presets ? { presets: state.presets } : {}),
      ...(state.activePresetId ? { activePresetId: state.activePresetId } : {}),
      ...(state.homeDefault ? { homeDefault: state.homeDefault } : {}),
    },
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
      visualization: widget.metadata.visualization ?? null,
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
  const em = (resolve('em') as EntityManager).fork({ clear: true, freshEventManager: true, useContext: true })
  const rbac = resolve('rbacService') as RbacService

  const userId = await resolveUserDataSubject(em, auth)
  if (!userId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const organizationId = await resolveDashboardOrganization(req, container, auth)
  if (organizationId instanceof Response) return organizationId
  const scope: LayoutScope = {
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
      resourceId: scope.userId,
      operation: 'update',
      mutationPayload: parsed.data,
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

  // The version check and the write happen in one transaction on the locked layout row, so two
  // overlapping saves of the same version cannot both pass: the second one waits for the first,
  // then sees the new version and answers 409.
  const expectedVersion = readOptimisticLockExpected(req)
  let outcome: Response | SavedLayoutOutcome
  try {
    outcome = await em.transactional(async (tem): Promise<Response | SavedLayoutOutcome> => {
      let layout = await loadScopeLayout(tem, scope, { lock: true })
      const previousState = normalizeLayoutState(layout?.layoutJson)
      const preferences = parsed.data.preferences ?? previousState.preferences
      const presetPayloads = parsed.data.presets ?? previousState.presets
      const sanitizedPresets = presetPayloads?.map((preset) => ({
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
      const viewsSent = parsed.data.presets !== undefined
      const requestedActivePresetId = parsed.data.activePresetId ?? (viewsSent ? undefined : previousState.activePresetId)
      const activePresetId = sanitizedPresets?.some((preset) => preset.id === requestedActivePresetId) ? requestedActivePresetId : undefined
      const homeDefault = resolveHomeDefault(parsed.data.homeDefault ?? (viewsSent ? undefined : previousState.homeDefault), sanitizedPresets)

      // The whole layout (every saved view) is written at once, so a tab holding an older copy must not
      // replace edits made elsewhere: the client sends the version it loaded and a mismatch answers 409.
      try {
        assertOptimisticLock({
          resourceKind: RESOURCE_KIND,
          resourceId: scope.userId,
          expected: expectedVersion,
          current: layoutVersion(layout),
        })
      } catch (err) {
        if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
        throw err
      }

      // The user's personal filter sets of shared views stay as stored when a save sends preferences
      // without them; an explicit map, also an empty one, replaces them.
      const keptViewFilters = parsed.data.preferences?.viewFilters === undefined ? previousState.preferences?.viewFilters : undefined
      const storedPreferences = preferences || keptViewFilters
        ? { ...(preferences ?? {}), ...(keptViewFilters ? { viewFilters: keptViewFilters } : {}) }
        : undefined
      // Which starter views the layout was already offered is server bookkeeping the client never
      // sends, so every save carries it over.
      const starterViews = previousState.starterViews
      const storedLayout = {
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
      const removedPresetIds = (previousState.presets ?? []).map((preset) => preset.id).filter((id) => !keptIds.has(id))
      const orphanShares = removedPresetIds.length > 0
        ? await findWithDecryption(
            tem,
            DashboardViewShare,
            {
              ownerUserId: scope.userId,
              presetId: { $in: removedPresetIds },
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
            },
            undefined,
            { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId ?? null },
          )
        : []
      for (const share of orphanShares) tem.remove(share)

      if (!layout) {
        layout = tem.create(DashboardLayout, {
          userId: scope.userId,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          layoutJson: storedLayout,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        tem.persist(layout)
      } else {
        layout.layoutJson = storedLayout
        layout.updatedAt = new Date()
      }
      await tem.flush()

      return {
        layout,
        storedPreferences,
        sanitizedPresets,
        activePresetId,
        homeDefault,
      }
    })
  } catch (err) {
    if (isUniqueViolation(err)) {
      const winner = await loadScopeLayout(em.fork({ clear: true }), scope)
      const currentIso = (layoutVersion(winner) ?? new Date()).toISOString()
      return NextResponse.json(buildOptimisticLockConflictBody(currentIso, expectedVersion ?? currentIso), { status: 409 })
    }
    throw err
  }
  if (outcome instanceof Response) return outcome
  const { layout, storedPreferences, sanitizedPresets, activePresetId, homeDefault } = outcome

  await guardResult.runAfterSuccess()

  return NextResponse.json({
    ok: true,
    updatedAt: layoutVersion(layout)?.toISOString() ?? null,
    ...(storedPreferences ? { preferences: storedPreferences } : {}),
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
