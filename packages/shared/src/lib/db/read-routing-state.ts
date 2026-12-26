/**
 * Browser-safe read-only accessor for the active read-routing scope.
 *
 * `enricher-runner` is transitively imported by client bundles (via
 * `query-extension-runner`), so it cannot statically import `node:async_hooks`
 * from `read-routing.ts`. Reading the shared `globalThis` registry directly
 * keeps client chunks free of Node built-ins while returning the exact live
 * server state when a `withReadReplica` scope is active.
 */

export const READ_ROUTING_STATE_KEY = Symbol.for('@open-mercato/shared.readRouting.v1')

type ReadRoutingScopeProbe = {
  storage?: {
    getStore(): { root?: { routedReads?: number } } | undefined
  }
}

/**
 * True when the current scope has served at least one read from a replica.
 * A caller that caches what it read (e.g. the CRUD list or enricher cache)
 * must not store a result that may be stale.
 */
export function hasRoutedReadsInScope(): boolean {
  const globals = globalThis as typeof globalThis & { [READ_ROUTING_STATE_KEY]?: ReadRoutingScopeProbe }
  return (globals[READ_ROUTING_STATE_KEY]?.storage?.getStore()?.root?.routedReads ?? 0) > 0
}
