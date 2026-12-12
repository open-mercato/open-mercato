export type RouteFeatureContext = {
  requireFeatures: string[]
  effectiveOrganizationId: string | null
  organizationAdjusted?: boolean
}

const ROUTE_FEATURE_CONTEXT_STORE_KEY = Symbol.for('open-mercato.access.routeFeatureContext')

type RouteFeatureContextGlobal = typeof globalThis & {
  [ROUTE_FEATURE_CONTEXT_STORE_KEY]?: WeakMap<object, RouteFeatureContext>
}

function getStore(): WeakMap<object, RouteFeatureContext> {
  const globalStore = globalThis as RouteFeatureContextGlobal
  let store = globalStore[ROUTE_FEATURE_CONTEXT_STORE_KEY]
  if (!store) {
    store = new WeakMap<object, RouteFeatureContext>()
    globalStore[ROUTE_FEATURE_CONTEXT_STORE_KEY] = store
  }
  return store
}

function isBindable(request: unknown): request is object {
  return !!request && (typeof request === 'object' || typeof request === 'function')
}

export function bindRouteFeatureContext(request: unknown, context: RouteFeatureContext): void {
  if (!isBindable(request)) return
  getStore().set(request, {
    requireFeatures: [...context.requireFeatures],
    effectiveOrganizationId: context.effectiveOrganizationId ?? null,
    ...(context.organizationAdjusted ? { organizationAdjusted: true } : {}),
  })
}

export function getRouteFeatureContext(request: unknown): RouteFeatureContext | null {
  if (!isBindable(request)) return null
  return getStore().get(request) ?? null
}
