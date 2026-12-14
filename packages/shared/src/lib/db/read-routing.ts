import { AsyncLocalStorage } from 'node:async_hooks'
import { classifyReplicaReadFailure, type ReplicaReadFailure } from './pg-errors'
import { currentDatabaseExecutionContext, type DatabaseExecutionSource } from './runtime'

/**
 * Request-scoped read-replica routing.
 *
 * A read goes to a replica only inside a `withReadReplica` scope, for an allowed
 * execution source, while the scope is not pinned to the primary, outside a
 * transaction, and while at least one replica is healthy. The first request for
 * a write connection (any ORM write, a transaction, an untyped `getKysely()`)
 * pins the rest of the scope to the primary.
 */

export type ReadRouteReason = 'ineligible' | 'source' | 'sticky' | 'unconfigured' | 'unhealthy' | 'routed'

export type ReadRouteDecision = Readonly<{ target: 'primary' | 'replica'; reason: ReadRouteReason }>

export type WithReadReplicaOptions = Readonly<{
  /**
   * Execution source used only when no database execution context is active
   * (no runtime adapter registered). An active context's source always wins.
   */
  source?: DatabaseExecutionSource
  /**
   * Module id whose reads run in this scope. A module with its own replicas
   * (`DATABASE_READ_URL__<MODULE_ID>`) reads only from those; any other module
   * uses the shared `DATABASE_READ_URL` replicas. Matched case-insensitively.
   * The outermost scope's module wins for nested calls.
   */
  module?: string
}>

/** @internal Registered by the replica-aware driver while replicas are configured. */
export type ReadReplicaRouter = Readonly<{
  allowsSource(source: DatabaseExecutionSource): boolean
  /** `none`: no replica serves this module; `unavailable`: its replicas are all out of rotation. */
  replicaAvailability(module: string | undefined): 'available' | 'unavailable' | 'none'
}>

type RootFrame = {
  sticky: boolean
  routedReads: number
  source?: DatabaseExecutionSource
  module?: string
}

type Frame = Readonly<{
  root: RootFrame
  forcePrimary: boolean
}>

type ReadRoutingState = {
  storage: AsyncLocalStorage<Frame>
  router?: ReadReplicaRouter
}

const stateKey = Symbol.for('@open-mercato/shared.readRouting.v1')
const replicaFailureKey = Symbol.for('@open-mercato/shared.readReplicaFailure.v1')

function state(): ReadRoutingState {
  const globals = globalThis as typeof globalThis & { [stateKey]?: ReadRoutingState }
  globals[stateKey] ??= { storage: new AsyncLocalStorage<Frame>() }
  return globals[stateKey]
}

/**
 * Runs `callback` in a scope whose plain reads may be served by a read replica.
 * Nested calls reuse the outer scope. Inside a transaction the scope has no
 * effect: MikroORM pins transactional statements to the transaction connection.
 */
export function withReadReplica<T>(callback: () => Promise<T>, options?: WithReadReplicaOptions): Promise<T> {
  const current = state()
  if (current.storage.getStore()) return callback()
  const root: RootFrame = { sticky: false, routedReads: 0, source: options?.source, module: options?.module?.toLowerCase() }
  return current.storage.run({ root, forcePrimary: false }, callback)
}

/** Pins the rest of the current `withReadReplica` scope to the primary. */
export function markPrimarySticky(): void {
  const frame = state().storage.getStore()
  if (frame) frame.root.sticky = true
}

/** @internal Resolves where a read requested right now should go. */
export function resolveReadRoute(): ReadRouteDecision {
  const current = state()
  const frame = current.storage.getStore()
  if (!frame || !current.router) return { target: 'primary', reason: 'ineligible' }
  if (frame.root.sticky || frame.forcePrimary) return { target: 'primary', reason: 'sticky' }
  const source = currentDatabaseExecutionContext()?.source ?? frame.root.source
  if (!source || !current.router.allowsSource(source)) return { target: 'primary', reason: 'source' }
  const availability = current.router.replicaAvailability(frame.root.module)
  if (availability === 'none') return { target: 'primary', reason: 'unconfigured' }
  if (availability === 'unavailable') return { target: 'primary', reason: 'unhealthy' }
  return { target: 'replica', reason: 'routed' }
}

/** @internal The module id of the current `withReadReplica` scope, if it named one. */
export function currentReadReplicaModule(): string | undefined {
  return state().storage.getStore()?.root.module
}

/** True when a read issued right now would be routed to a replica. */
export function isReadReplicaEligible(): boolean {
  return resolveReadRoute().target === 'replica'
}

/** @internal Called by the driver when it hands out a replica connection. */
export function noteRoutedRead(): void {
  const frame = state().storage.getStore()
  if (frame) frame.root.routedReads += 1
}

/**
 * True when the current scope has served at least one read from a replica.
 * A caller that caches what it read (e.g. the CRUD list cache) must not store a
 * result that may be stale.
 */
export function hasRoutedReadsInScope(): boolean {
  return (state().storage.getStore()?.root.routedReads ?? 0) > 0
}

/** @internal */
export function registerReadReplicaRouter(router: ReadReplicaRouter | undefined): void {
  state().router = router
}

/** @internal Unregisters `router` only if it is still the active one. */
export function unregisterReadReplicaRouter(router: ReadReplicaRouter): void {
  const current = state()
  if (current.router === router) current.router = undefined
}

/** @internal Tags an error raised by a replica pool so callers can fall back to the primary. */
export function tagReplicaFailure(error: unknown, poolId: string): void {
  if (!error || typeof error !== 'object') return
  try {
    Object.defineProperty(error, replicaFailureKey, { value: poolId, configurable: true, enumerable: false })
  } catch {}
}

function readReplicaTag(error: unknown): string | null {
  let layer: unknown = error
  for (let depth = 0; depth < 4 && layer && typeof layer === 'object'; depth += 1) {
    const tagged = (layer as { [replicaFailureKey]?: unknown })[replicaFailureKey]
    if (typeof tagged === 'string') return tagged
    const record = layer as { cause?: unknown; previous?: unknown }
    layer = record.previous ?? record.cause
  }
  return null
}

/** @internal The replica failure kind behind `error`, or `null` when the primary should not retry it. */
export function replicaFallbackReason(error: unknown): ReplicaReadFailure | null {
  if (!readReplicaTag(error)) return null
  return classifyReplicaReadFailure(error)
}

/** @internal Runs `callback` outside any `withReadReplica` scope (background work started from a request). */
export function runOutsideReadRouting<T>(callback: () => T): T {
  return state().storage.exit(callback)
}

/**
 * Runs `callback` with replica routing disabled for this branch of the scope.
 * Use it for reads whose result outlives the request (e.g. auth, ACL or
 * organization-scope lookups that fill shared caches).
 */
export function runOnPrimary<T>(callback: () => Promise<T>): Promise<T> {
  const current = state()
  const frame = current.storage.getStore()
  if (!frame) return callback()
  return current.storage.run({ root: frame.root, forcePrimary: true }, callback)
}

/**
 * Runs a read that may use a replica (e.g. through `em.getKysely({ type: 'read' })`).
 * If a replica fails it for a connection-class reason, a hot-standby recovery
 * conflict, or a read-only rejection, the read is re-run once on the primary.
 * Only wrap reads: the callback can run twice.
 */
export async function runReadWithFallback<T>(read: () => Promise<T>): Promise<T> {
  if (!isReadReplicaEligible()) return read()
  try {
    return await read()
  } catch (error) {
    const reason = replicaFallbackReason(error)
    if (!reason) throw error
    if (reason === 'read-only') markPrimarySticky()
    return runOnPrimary(read)
  }
}
