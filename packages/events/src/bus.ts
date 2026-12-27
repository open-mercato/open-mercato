import { getEventCausation } from '@open-mercato/shared/lib/events/causation'
import { resolveCurrentDatabaseExecutionContext, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { createQueue } from '@open-mercato/queue'
import { createRoutedQueueProducer, getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { QueueDriverError } from '@open-mercato/queue/driver'
import { closeQueueProviders, isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { getBullMQPrefix } from '@open-mercato/queue/bullmqOptions'
import type { Queue } from '@open-mercato/queue'
<<<<<<< HEAD
import type { ScopedResolveContainer } from '@open-mercato/shared/lib/di/scopedContainer'
=======
import { databaseTenantInferred, eventScopeProvenanceVersion, hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { buildScopedContainerFromResolve, type ScopedResolveContainer } from '@open-mercato/shared/lib/di/scopedContainer'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isDeferredShutdownEnabled, registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { isSingleDeliveryRequested } from './single-delivery'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import {
  getDeclaredEvent,
  isBroadcastEvent,
  isCoalescedBroadcastEvent,
  isCrossProcessBroadcastEvent,
  isPortalBroadcastEvent,
  isPrivateCrossProcessBroadcastEvent,
  isPrivateCrossProcessEventEmitter,
} from '@open-mercato/shared/modules/events'
import {
  BROADCAST_FLUSH_DEADLINE_MS,
  flushPendingBroadcasts,
  resolveBroadcastCoalesceIntervalMs,
  submitBroadcast,
} from './broadcast-coalescer'
import {
  inferModuleIdFromResourceId,
  withModuleResourceUsage,
} from '@open-mercato/shared/lib/modules/resource-usage'
export { registerCrossProcessEventListener, CROSS_PROCESS_EVENT_INSTANCE_ID } from './bridge'
import { publishCrossProcessEvent } from './bridge'
import type {
  EventBus,
  CreateBusOptions,
  SubscriberHandler,
  SubscriberContext,
  SubscriberDescriptor,
  EventPayload,
  EmitOptions,
  QueuedDispatchResult,
} from './types'

/** Queue name for persistent events */
const EVENTS_QUEUE_NAME = 'events'

const logger = createLogger('events')

type RegisteredSubscriber = {
  id?: string
  moduleId?: string
  event: string
  handler: SubscriberHandler
  persistent?: boolean
}

type SubscriberPayloadResolver = (reference: EventPayload, context: SubscriberContext) => Promise<EventPayload>

// Resolve inside each subscriber's own DI and database scope. The service name
// comes exclusively from module registration, never from a job or its fields.
function invokeSubscriber(subscriber: RegisteredSubscriber, payload: EventPayload, context: SubscriberContext) {
  const service = context.eventName ? getDeclaredEvent(context.eventName)?.subscriberPayloadService : undefined
  if (!service) return subscriber.handler(payload, context)
  const resolvePayload = context.resolve<SubscriberPayloadResolver>(service)
  return resolvePayload(payload, context).then((value) => subscriber.handler(value, context))
}

/**
 * When enabled, a persistent emit delivers each subscriber on exactly one path:
 * persistent-marked subscribers are skipped inline (the events worker dispatches
 * them via pattern match, so wildcard persistent subscribers are reached), while
 * ephemeral subscribers keep running inline. Defaults ON.
 *
 * The bus never second-guesses this against "is a worker running": the queue is
 * durable, so a persistent emit with no worker yet is delayed, not lost, and a
 * worker started later drains the backlog. Delivering inline instead would move
 * the work back onto the caller's request path — exactly what a split app/worker
 * deployment sets `AUTO_SPAWN_WORKERS=false` to avoid.
 *
 * The events worker asks this same bus for its subscribers via `dispatchQueued`,
 * so both halves of single-delivery read one decision.
 */
function isSingleDeliveryEnabled(): boolean {
  return isSingleDeliveryRequested()
}

type GlobalEventTap = (event: string, payload: EventPayload, options?: EmitOptions) => void | Promise<void>
const GLOBAL_EVENT_TAPS_KEY = '__openMercatoEventBusGlobalTaps__'

function hasTrustedTenantScope(options?: EmitOptions): boolean {
  return typeof options?.tenantId === 'string' && options.tenantId.trim().length > 0
}

function readSubscriberEventScope(options?: EmitOptions): SubscriberContext['eventScope'] {
  if (options?.tenantId === undefined) return undefined
  return {
    tenantId: options.tenantId,
    organizationId: options.organizationId,
    ...(options.tenantId === null && options.allowAllTenants === true ? { allowAllTenants: true } : {}),
  }
}

function normalizePayloadScope(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isBrowserBroadcastEvent(event: string): boolean {
  return isBroadcastEvent(event) || isPortalBroadcastEvent(event)
}

/** Relayed over the bridge: both browser audiences plus private coordination; each consumer filters by its own flag. */
function shouldPublishCrossProcess(event: string): boolean {
  return isCrossProcessBroadcastEvent(event) || isPortalBroadcastEvent(event)
}

function resolveCrossProcessEmitOptions(
  event: string,
  payload: EventPayload,
  options?: EmitOptions,
): EmitOptions | undefined {
  if (options?.tenantId === null) return options
  if (hasTrustedTenantScope(options) && !hasDatabaseInferredTenant(options)) return options
  // Preserve the public raw EventBus contract for legacy clientBroadcast and
  // portalBroadcast emitters. These callers are trusted server code and
  // historically supplied their scope in the typed payload. Tenant-managed
  // workflow execution passes scope in options, while private cross-process
  // events never take this path.
  if (!isBrowserBroadcastEvent(event) || isPrivateCrossProcessBroadcastEvent(event)) return options
  const tenantId = hasTrustedTenantScope(options)
    ? normalizePayloadScope(options?.tenantId)
    : normalizePayloadScope((payload as Record<string, unknown>)?.tenantId)
  if (!tenantId) return options
  const organizationId = normalizePayloadScope(options?.organizationId)
    ?? normalizePayloadScope((payload as Record<string, unknown>)?.organizationId)
  const optionOrganizationIds = collectStringScopes(options?.organizationIds)
  const payloadOrganizationIds = collectStringScopes((payload as Record<string, unknown>)?.organizationIds)
  const organizationIds = optionOrganizationIds.length > 0 ? optionOrganizationIds : payloadOrganizationIds
  return {
    ...options,
    tenantId,
    ...(organizationId ? { organizationId } : {}),
    ...(organizationIds.length > 0 ? { organizationIds } : {}),
  }
}

function collectStringScopes(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const values: string[] = []
  for (const value of input) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    values.push(trimmed)
  }
  return values
}

// Sorted so an audience keys identically however the caller ordered it, and
// explicitly comparator-ed per the #3620 guard.
function sortScopes(scopes: Set<string>): string[] {
  return Array.from(scopes).sort((left, right) => left.localeCompare(right))
}

/**
 * Coalescing key for the browser dispatch of one event.
 *
 * Built from the raw union of every dimension the SSE audience filter
 * (`matchesAudience` in `events/api/stream/route.ts`) reads — tenant,
 * organization, recipient user and recipient role — taken from BOTH the
 * trusted `options` and the payload, without calling `resolveCrossProcessEmitOptions`
 * or any other resolver. Those resolvers pick one source to trust for delivery
 * semantics; the key instead has to key on every dimension a connection can be
 * filtered by, or one audience's emit would silently replace another
 * audience's pending delivery — recipient/role targeting and a portal-only
 * event (which carries no trusted `options` scope at all) included.
 *
 * Options and payload scope stay in separate segments, never merged: the three
 * filters each read a different source, so `options` org A + payload org B must
 * not key like the reverse. The options tenant segment encodes PRESENCE, not
 * just value — the backoffice `hasTrustedScope` is a presence test, so `{}` and
 * `{ tenantId: undefined }` take different filter branches and must not share
 * a key.
 *
 * Scope is part of the key by necessity, not for granularity: a key with no
 * scope segments would let a burst in one tenant suppress another tenant's
 * delivery and then deliver the first tenant's payload in its place.
 */
function buildBroadcastCoalesceKey(event: string, payload: EventPayload, options?: EmitOptions): string {
  const data = (payload ?? {}) as Record<string, unknown>

  const payloadTenantId = normalizePayloadScope(data.tenantId) ?? ''
  const optionsTenantToken = options && Object.prototype.hasOwnProperty.call(options, 'tenantId')
    ? `=${normalizePayloadScope(options.tenantId) ?? ''}`
    : 'absent'

  const optionsOrganizationScopes = new Set<string>()
  const optionsOrganizationId = normalizePayloadScope(options?.organizationId)
  if (optionsOrganizationId) optionsOrganizationScopes.add(optionsOrganizationId)
  for (const organizationId of collectStringScopes(options?.organizationIds)) {
    optionsOrganizationScopes.add(organizationId)
  }

  const payloadOrganizationScopes = new Set<string>()
  const payloadOrganizationId = normalizePayloadScope(data.organizationId)
  if (payloadOrganizationId) payloadOrganizationScopes.add(payloadOrganizationId)
  for (const organizationId of collectStringScopes(data.organizationIds)) {
    payloadOrganizationScopes.add(organizationId)
  }

  const recipientUserScopes = new Set<string>()
  const recipientUserId = normalizePayloadScope(data.recipientUserId)
  if (recipientUserId) recipientUserScopes.add(recipientUserId)
  for (const userId of collectStringScopes(data.recipientUserIds)) {
    recipientUserScopes.add(userId)
  }

  const recipientRoleScopes = new Set<string>()
  const recipientRoleId = normalizePayloadScope(data.recipientRoleId)
  if (recipientRoleId) recipientRoleScopes.add(recipientRoleId)
  for (const roleId of collectStringScopes(data.recipientRoleIds)) {
    recipientRoleScopes.add(roleId)
  }

  return [
    event,
    payloadTenantId,
    optionsTenantToken,
    sortScopes(payloadOrganizationScopes).join(','),
    sortScopes(optionsOrganizationScopes).join(','),
    sortScopes(recipientUserScopes).join(','),
    sortScopes(recipientRoleScopes).join(','),
  ].join('::')
}

function getGlobalEventTaps(): Set<GlobalEventTap> {
  const existing = (globalThis as Record<string, unknown>)[GLOBAL_EVENT_TAPS_KEY]
  if (existing instanceof Set) {
    return existing as Set<GlobalEventTap>
  }
  const created = new Set<GlobalEventTap>()
  ;(globalThis as Record<string, unknown>)[GLOBAL_EVENT_TAPS_KEY] = created
  return created
}

export function registerGlobalEventTap(handler: GlobalEventTap): () => void {
  const taps = getGlobalEventTaps()
  taps.add(handler)
  return () => {
    taps.delete(handler)
  }
}

/** Job data structure for queued events */
type EventJobData = {
  event: string
  payload: EventPayload
  options?: EmitOptions
  /**
   * Set by the producer when it already ran the persistent subscribers inline
   * (single-delivery reconciled off). The worker skips such jobs, so the app and
   * the worker staying exactly-once no longer depends on both processes agreeing
   * about `OM_EVENTS_SINGLE_DELIVERY`. Absent on jobs queued before this field
   * existed, which keeps their behavior unchanged.
   */
  persistentDeliveredInline?: boolean
  /**
   * When present and non-empty, dispatch only the named persistent subscriber IDs.
   * Used when isolating partial fan-out failures so already-succeeded sibling
   * subscribers (webhooks, workflows, etc.) are not replayed on retry.
   */
  targetSubscriberIds?: string[]
}

// Process-wide cache of the async (BullMQ) persistent-events producer queue.
// Each authenticated request builds a fresh DI container and event bus, so a
// per-bus producer queue opened a new ioredis connection per write request that
// was never closed — leaking one Redis connection per request until maxclients
// exhaustion. Memoizing the producer on `globalThis` (keyed by Redis URL, so a
// reconfigured URL still gets its own queue) keeps it at one connection per
// process, mirroring the `GLOBAL_EVENT_TAPS_KEY` and `getCachedRateLimiterService`
// patterns. The local (file-based) strategy holds no pooled connection and its
// base dir is cwd-relative, so it stays per-bus.
const EVENTS_PRODUCER_QUEUE_KEY = '__openMercatoEventsProducerQueues__'
const EVENTS_UNSHARED_PRODUCER_QUEUES_KEY = '__openMercatoEventsUnsharedProducerQueues__'
const EVENTS_PRODUCER_SHUTDOWN_KEY = '__openMercatoEventsProducerShutdown__'
const EVENTS_PRODUCER_SHUTDOWN_HOOK_ID = 'events:producer'
const EVENTS_ROUTED_PRODUCER_ACTIVE_KEY = '__openMercatoEventsRoutedProducerActive__'
const EVENTS_ROUTED_PRODUCER_FLUSH_PROMISE_KEY = '__openMercatoEventsRoutedProducerFlushPromise__'
const EVENTS_ROUTED_PRODUCER_SHUTDOWN_HOOK_ID = 'events:routed-producer'
const EVENTS_ROUTED_FLUSH_DEADLINE_MS = 10_000
const BROADCAST_COALESCER_SHUTDOWN_KEY = '__openMercatoBroadcastCoalescerShutdown__'
const BROADCAST_COALESCER_SHUTDOWN_HOOK_ID = 'events:broadcast-coalescer'

function isSharedProducerEnabled(): boolean {
  return parseBooleanWithDefault(process.env.OM_EVENTS_SHARED_PRODUCER, true)
}

function getProducerQueueRegistry(): Map<string, Queue<EventJobData>> {
  const existing = (globalThis as Record<string, unknown>)[EVENTS_PRODUCER_QUEUE_KEY]
  if (existing instanceof Map) {
    return existing as Map<string, Queue<EventJobData>>
  }
  const created = new Map<string, Queue<EventJobData>>()
  ;(globalThis as Record<string, unknown>)[EVENTS_PRODUCER_QUEUE_KEY] = created
  return created
}

function getUnsharedProducerQueues(): Set<Queue<EventJobData>> {
  const existing = (globalThis as Record<string, unknown>)[EVENTS_UNSHARED_PRODUCER_QUEUES_KEY]
  if (existing instanceof Set) {
    return existing as Set<Queue<EventJobData>>
  }
  const created = new Set<Queue<EventJobData>>()
  ;(globalThis as Record<string, unknown>)[EVENTS_UNSHARED_PRODUCER_QUEUES_KEY] = created
  return created
}

function registerProducerShutdownHook(): void {
  if ((globalThis as Record<string, unknown>)[EVENTS_PRODUCER_SHUTDOWN_KEY]) return
  const shutdown = async () => {
    const scope = globalThis as Record<string, unknown>
    const registry = scope[EVENTS_PRODUCER_QUEUE_KEY] instanceof Map
      ? (scope[EVENTS_PRODUCER_QUEUE_KEY] as Map<string, Queue<EventJobData>>)
      : null
    const unshared = scope[EVENTS_UNSHARED_PRODUCER_QUEUES_KEY] instanceof Set
      ? (scope[EVENTS_UNSHARED_PRODUCER_QUEUES_KEY] as Set<Queue<EventJobData>>)
      : null
    const queues = [
      ...(registry ? [...registry.values()] : []),
      ...(unshared ? [...unshared.values()] : []),
    ]
    registry?.clear()
    unshared?.clear()
    delete scope[EVENTS_PRODUCER_SHUTDOWN_KEY]
    await Promise.allSettled(
      queues.map((sharedQueue) => {
        try {
          return Promise.resolve(sharedQueue.close()).catch((error) => {
            logger.warn('Failed to close event producer queue', { err: error })
            reportTelemetryError(error, {
              module: 'events',
              code: 'events.producer_queue_close_failed',
            })
          })
        } catch (error) {
          logger.warn('Failed to close event producer queue', { err: error })
          reportTelemetryError(error, {
            module: 'events',
            code: 'events.producer_queue_close_failed',
          })
          return Promise.resolve()
        }
      }),
    )
  }
  registerDeferredShutdownHook(EVENTS_PRODUCER_SHUTDOWN_HOOK_ID, shutdown)
  ;(globalThis as Record<string, unknown>)[EVENTS_PRODUCER_SHUTDOWN_KEY] = true
}

/**
 * Deliver the tail of any in-flight coalesced burst on the way out, so stopping
 * a worker mid-import does not leave browsers a window behind. Registered
 * independently of the producer hook: coalescing is in play whether or not this
 * process ever opened an async producer queue.
 *
 * `beforeExit` matters as much as the signals here. The trailing timer is
 * unref'd so a pending browser delivery never holds a process open, which means
 * a short-lived emitter — a CLI import, a one-shot script — reaches a natural
 * exit with the tail still queued and no signal ever fired. `beforeExit` runs
 * exactly when the loop has drained, which is precisely that case.
 *
 * `createEventBus` calls this in every process that bootstraps DI — the app,
 * every worker, and every `mercato` CLI command — so a bare `process.once`
 * listener here would take away Node's default SIGINT/SIGTERM exit process-wide:
 * once ANY listener is registered for a signal, Node stops exiting on it, and
 * this listener only flushes, never exits. A one-shot CLI command (seed,
 * import, reindex) with no graceful-shutdown handler of its own would then
 * swallow the first Ctrl+C or SIGTERM and keep running until SIGKILL. The
 * per-signal handler below flushes, then restores the default behavior itself
 * — by re-raising the signal — but only when it was the last listener
 * (`once` already removed itself before this body runs): a process with its
 * own graceful-shutdown handler (the queue worker, `mercato server`) keeps
 * that handler in charge of the actual exit, and this hook just adds the flush
 * alongside it. Every flush here is capped at BROADCAST_FLUSH_DEADLINE_MS, so a
 * hung dispatch cannot hold a stop until SIGKILL.
 */
function flushRoutedEventsProducer(deadlineMs = EVENTS_ROUTED_FLUSH_DEADLINE_MS): Promise<void> {
  const scope = globalThis as Record<string, unknown>
  const existing = scope[EVENTS_ROUTED_PRODUCER_FLUSH_PROMISE_KEY] as Promise<void> | undefined
  if (existing) return existing
  if (!scope[EVENTS_ROUTED_PRODUCER_ACTIVE_KEY]) return Promise.resolve()
  delete scope[EVENTS_ROUTED_PRODUCER_ACTIVE_KEY]
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = Promise.race([
    Promise.resolve().then(() => closeQueueProviders()).catch(() => {
      const code = 'events.routed_queue_close_failed'
      logger.warn('Failed to close routed event queue providers', { code })
      reportTelemetryError(new Error('Failed to close routed event queue providers'), { module: 'events', code })
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deadlineMs)
      timer.unref?.()
    }),
  ])
    .finally(() => {
      if (timer) clearTimeout(timer)
      if (scope[EVENTS_ROUTED_PRODUCER_FLUSH_PROMISE_KEY] === flush) {
        delete scope[EVENTS_ROUTED_PRODUCER_FLUSH_PROMISE_KEY]
      }
    })
  scope[EVENTS_ROUTED_PRODUCER_FLUSH_PROMISE_KEY] = flush
  return flush
}

function registerRoutedProducerShutdownHook(): void {
  if ((globalThis as Record<string, unknown>)[EVENTS_ROUTED_PRODUCER_ACTIVE_KEY]) return
  ;(globalThis as Record<string, unknown>)[EVENTS_ROUTED_PRODUCER_ACTIVE_KEY] = true
  registerDeferredShutdownHook(EVENTS_ROUTED_PRODUCER_SHUTDOWN_HOOK_ID, () => flushRoutedEventsProducer())
}

function registerBroadcastCoalescerShutdownHook(): void {
  if ((globalThis as Record<string, unknown>)[BROADCAST_COALESCER_SHUTDOWN_KEY]) return
  registerDeferredShutdownHook(
    BROADCAST_COALESCER_SHUTDOWN_HOOK_ID,
    () => flushPendingBroadcasts({ deadlineMs: BROADCAST_FLUSH_DEADLINE_MS }),
    { deadlineMs: BROADCAST_FLUSH_DEADLINE_MS },
  )
  const flushImmediate = async (beforeExit: boolean) => {
    const deferred = isDeferredShutdownEnabled()
    if (deferred && !beforeExit) return
    const results = await Promise.allSettled([
      flushPendingBroadcasts({ deadlineMs: BROADCAST_FLUSH_DEADLINE_MS }),
      ...(deferred ? [] : [flushRoutedEventsProducer()]),
    ])
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn('Failed to flush pending events during shutdown', { err: result.reason })
      }
    }
  }
  const handleSignal = (signal: NodeJS.Signals) => {
    void flushImmediate(false).finally(() => {
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal)
      }
    })
  }
  process.once('SIGTERM', () => handleSignal('SIGTERM'))
  process.once('SIGINT', () => handleSignal('SIGINT'))
  process.once('beforeExit', () => {
    void flushImmediate(true)
  })
  ;(globalThis as Record<string, unknown>)[BROADCAST_COALESCER_SHUTDOWN_KEY] = true
}

type EventBusGenerationState = {
  listeners: Map<string, Set<RegisteredSubscriber>>
  persistentSubscribers: Set<RegisteredSubscriber>
  queue: Queue<EventJobData> | null
}

function createEventBusGenerationState(): EventBusGenerationState {
  return { listeners: new Map(), persistentSubscribers: new Set(), queue: null }
}

/**
 * Creates an event bus instance.
 *
 * The event bus provides:
 * - In-memory event delivery to registered handlers
 * - Optional persistence via the queue package when `persistent: true`
 *
 * @param opts - Configuration options
 * @returns An EventBus instance
 *
 * @example
 * ```typescript
 * const bus = createEventBus({
 *   resolve: container.resolve.bind(container),
 *   queueStrategy: 'local', // or 'async' for BullMQ
 * })
 *
 * // Register a handler
 * bus.on('user.created', async (payload, ctx) => {
 *   const userService = ctx.resolve('userService')
 *   await userService.sendWelcomeEmail(payload.userId)
 * })
 *
 * // Emit an event (immediate delivery)
 * await bus.emit('user.created', { userId: '123' })
 *
 * // Emit with persistence (for async worker processing)
 * await bus.emit('order.placed', { orderId: '456' }, { persistent: true })
 * ```
 */
export function createEventBus(opts: CreateBusOptions): EventBus {
  return createEventBusWithState(opts, createEventBusGenerationState())
}

export function createScopedEventBusFactory(options: Omit<CreateBusOptions, 'resolve' | 'container'> = {}) {
  const state = createEventBusGenerationState()
  return Object.assign(
    (resolve: CreateBusOptions['resolve'], container?: ScopedResolveContainer): EventBus =>
      createEventBusWithState({ ...options, resolve, container }, createEventBusGenerationState(), state),
    {
      definitions: createEventBusWithState({
        ...options,
        resolve: () => { throw new Error('[internal] Event definitions cannot resolve caller services') },
      }, state),
    },
  )
}

function createEventBusWithState(
  opts: CreateBusOptions,
  state: EventBusGenerationState,
  definitions?: EventBusGenerationState,
): EventBus {
  registerBroadcastCoalescerShutdownHook()

  // In-memory listeners for immediate event delivery
  const listeners = state.listeners
  // Subscribers registered as persistent (worker-dispatched). Used by the
  // single-delivery path to skip them inline on a persistent emit.
  const persistentSubscribers = state.persistentSubscribers
  const queueState = definitions ?? state
  function* listenerEntries() {
    if (definitions) yield* definitions.listeners
    yield* listeners
  }
  const isPersistentSubscriber = (subscriber: RegisteredSubscriber) =>
    persistentSubscribers.has(subscriber) || definitions?.persistentSubscribers.has(subscriber) === true

  // Determine queue strategy from options or environment
  const queueStrategy = opts.queueStrategy ??
    (resolveQueueStrategySetting() === 'async' ? 'async' : 'local')

  function isExternallyRoutedEvents(): boolean {
    return opts.queueStrategy === undefined && isExternalQueueSelected(EVENTS_QUEUE_NAME)
  }

  /**
   * Gets or creates the queue instance for persistent events.
   *
   * The async (BullMQ) producer is memoized process-wide so the per-request
   * event bus reuses one Redis connection instead of leaking one per write
   * request. The local strategy stays per-bus (no pooled connection, cwd-relative
   * base dir). Set `OM_EVENTS_SHARED_PRODUCER=0` to fall back to per-bus producers.
   */
  function getQueue(): Queue<EventJobData> {
    if (queueStrategy !== 'async' || !isSharedProducerEnabled()) {
      if (!queueState.queue) {
        if (queueStrategy === 'async') {
          const queue = createQueue<EventJobData>(EVENTS_QUEUE_NAME, 'async')
          queueState.queue = queue
          getUnsharedProducerQueues().add(queue)
          registerProducerShutdownHook()
        } else {
          queueState.queue = createQueue<EventJobData>(EVENTS_QUEUE_NAME, 'local')
        }
      }
      return queueState.queue
    }

    const connection = getQueueRedisConnectionOptions()
    const registry = getProducerQueueRegistry()
    const bullPrefix = getBullMQPrefix()
    const cacheKey = bullPrefix
      ? `async:${bullPrefix}:${JSON.stringify(connection)}`
      : `async:${JSON.stringify(connection)}`
    let shared = registry.get(cacheKey)
    if (!shared) {
      shared = createQueue<EventJobData>(EVENTS_QUEUE_NAME, 'async', {
        connection,
      })
      registry.set(cacheKey, shared)
      registerProducerShutdownHook()
    }
    return shared
  }

  /**
   * Delivers an event to all registered in-memory handlers.
   * Supports wildcard pattern matching for event patterns.
   *
   * Handler errors are logged and delivery continues - one bad subscriber must
   * not stop the others. The count of failed PERSISTENT handlers is returned so
   * the caller can decide whether the inline run may be recorded as complete:
   * a persistent subscriber that threw inline has no retry of its own, so the
   * queued job must stay unstamped and let the worker run it again.
   */
  async function deliver(
    event: string,
    payload: EventPayload,
    options?: EmitOptions,
    skipPersistent = false,
    validateInvocation?: () => Promise<void>,
  ): Promise<{ persistentFailures: number }> {
    let persistentFailures = 0
    // Check all registered patterns (including wildcards)
    for (const [pattern, handlers] of listenerEntries()) {
      if (!matchEventPattern(event, pattern)) continue
      if (!handlers || handlers.size === 0) continue

      for (const subscriber of handlers) {
        // Single-delivery: persistent subscribers are dispatched by the worker,
        // so skip them inline to avoid double execution.
        if (skipPersistent && isPersistentSubscriber(subscriber)) continue
        await validateInvocation?.()
        try {
          // Pass eventName in context for wildcard handlers
          const moduleId = subscriber.moduleId ?? inferModuleIdFromResourceId(subscriber.id)
          await withModuleResourceUsage(
            {
              moduleId,
              surface: 'subscriber',
              operation: `${event} -> ${subscriber.id ?? subscriber.event}`,
              resourceId: subscriber.id ?? subscriber.event,
            },
            () => invokeSubscriber(subscriber, payload, {
              resolve: opts.resolve,
              container: opts.container,
              eventName: event,
              tenantId: options?.tenantId ?? null,
              organizationId: options?.organizationId ?? null,
              eventScope: readSubscriberEventScope(options),
<<<<<<< HEAD
=======
              ...(options?.causation ? { causation: options.causation } : {}),
              ...(hasDatabaseInferredTenant(options) ? databaseTenantInferred : {}),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
            }),
          )
        } catch (error) {
          if (isPersistentSubscriber(subscriber)) {
            persistentFailures += 1
          }
          logger.error('Handler error', { event, pattern, err: error })
          if (options?.rethrowHandlerErrors) {
            throw error
          }
          reportTelemetryError(error, {
            module: 'events',
            code: 'events.inline_handler_failed',
            attributes: { event, pattern },
          })
        }
      }
    }
    return { persistentFailures }
  }

  /**
   * Selects the subscribers the events worker owns for a queued event: every
   * pattern matching `event`, keeping persistent subscribers only, so wildcard
   * (`event: '*'`) persistent subscribers are reached exactly once here.
   *
   * Deliberately does NOT read `OM_EVENTS_SINGLE_DELIVERY`. Whether inline
   * delivery already happened is carried by the job's `persistentDeliveredInline`
   * stamp, so the producer owns that decision entirely and the worker cannot
   * disagree with it across processes. Reading the flag here would reintroduce
   * exactly that skew: a worker whose env has the flag off would fall back to
   * exact-match, re-running ephemeral subscribers the producer already ran inline
   * and never reaching wildcard persistent subscribers - the failure this whole
   * change exists to remove.
   *
   * Every job that reaches this point wants persistent-pattern selection: a job
   * is only dispatched when its stamp is false, which means either the producer
   * had single-delivery on, or the emit was enqueue-only (`deliverInline: false`,
   * documented as "every subscriber to the event is persistent").
   */
  function selectQueuedSubscribers(event: string, targetSubscriberIds?: string[]): RegisteredSubscriber[] {
    const targetSet = Array.isArray(targetSubscriberIds) && targetSubscriberIds.length > 0
      ? new Set(targetSubscriberIds)
      : null
    const matched: RegisteredSubscriber[] = []
    for (const [pattern, handlers] of listenerEntries()) {
      if (!matchEventPattern(event, pattern)) {
        continue
      }
      for (const subscriber of handlers) {
        if (!subscriber.persistent) continue
        if (targetSet && !targetSet.has(subscriber.id ?? subscriber.event)) continue
        matched.push(subscriber)
      }
    }
    return matched
  }

  /**
   * Dispatches a queued event on behalf of the events worker.
   *
   * Handler failures are returned instead of logged-and-swallowed the way
   * `deliver()` does them: the worker needs them to propagate so the queue retries
   * the job and eventually dead-letters it.
   *
   * Subscribers run against the caller's `resolve` when one is given, falling back
   * to the bus's own. The events worker passes its per-job `ctx.resolve`, which is
   * the container `createPerJobWorkerHandler` built for that job - the handle the
   * queue contract already hands it. Defaulting to `opts.resolve` instead would
   * bind subscribers to whichever container built the bus; that is the same object
   * on the default configuration, but not under `OM_BOOTSTRAP_CACHE`, where the
   * cached bus is replayed into later containers while its captured resolver stays
   * bound to the first.
   */
  async function dispatchQueued(
    event: string,
    payload: EventPayload,
    options?: EmitOptions,
    resolve?: <T = unknown>(name: string) => T,
    container?: ScopedResolveContainer,
    targetSubscriberIds?: string[],
  ): Promise<QueuedDispatchResult[]> {
    const subscribers = selectQueuedSubscribers(event, targetSubscriberIds)
    if (subscribers.length === 0) {
      return []
    }

    // `resolve` and `container` MUST describe the same scope. A caller's
    // container without a resolver resolves through that container; a caller's
    // resolver without a container gets no container rather than the bus's,
    // which under `OM_BOOTSTRAP_CACHE` belongs to a different request scope.
    const resolver = resolve ?? (container ? container.resolve.bind(container) : opts.resolve)
    const containerOverride = container ?? (resolve && resolve !== opts.resolve ? undefined : opts.container)

    type ScopableContainer = ScopedResolveContainer & {
      createScope?: () => ScopableContainer
      dispose?: () => Promise<void> | void
    }

    const tryForkEntityManager = (
      sourceResolve: <T = unknown>(name: string) => T,
      hasRegistration?: (name: string) => boolean,
    ): unknown | null => {
      if (typeof hasRegistration === 'function') {
        try {
          if (!hasRegistration('em')) return null
        } catch {
          return null
        }
      }
      try {
        const em = sourceResolve<{ fork?: (forkOpts?: { clear?: boolean; useContext?: boolean }) => unknown }>('em')
        if (em && typeof em.fork === 'function') {
          // Concurrent subscribers need independent identity maps even inside a request context.
          return em.fork({ clear: true, useContext: false })
        }
      } catch {
        // Container does not register `em` (e.g. lightweight test containers).
      }
      return null
    }

    const isolatePerSubscriber = subscribers.length > 1
    const settled = await Promise.allSettled(
<<<<<<< HEAD
      subscribers.map((subscriber) =>
        withModuleResourceUsage(
          {
            moduleId: subscriber.moduleId ?? inferModuleIdFromResourceId(subscriber.id),
            surface: 'subscriber',
            operation: `${event} -> ${subscriber.id ?? subscriber.event}`,
            resourceId: subscriber.id ?? subscriber.event,
          },
          () => subscriber.handler(payload, {
            resolve: resolver,
            container: containerOverride,
            eventName: event,
            tenantId: options?.tenantId ?? null,
            organizationId: options?.organizationId ?? null,
            eventScope: readSubscriberEventScope(options),
          }),
        ),
      ),
=======
      subscribers.map(async (subscriber) => {
        let subscriberResolve: <T = unknown>(name: string) => T = resolver
        let subscriberContainer: ScopedResolveContainer | undefined = containerOverride
        let scopeToDispose: ScopableContainer | null = null

        if (isolatePerSubscriber) {
          const parentContainer = containerOverride as ScopableContainer | undefined
          if (parentContainer && typeof parentContainer.createScope === 'function') {
            const childScope = parentContainer.createScope()
            const forkedEm = tryForkEntityManager(
              parentContainer.resolve.bind(parentContainer),
              parentContainer.hasRegistration?.bind(parentContainer),
            )
            if (forkedEm !== null) {
              childScope.register({ em: { resolve: () => forkedEm, isLeakSafe: true } })
            }
            subscriberResolve = childScope.resolve.bind(childScope)
            subscriberContainer = childScope
            scopeToDispose = childScope
          } else if (parentContainer) {
            const isolatedContainer = buildScopedContainerFromResolve(
              resolver,
              parentContainer.hasRegistration?.bind(parentContainer),
            )
            const forkedEm = tryForkEntityManager(
              resolver,
              parentContainer.hasRegistration?.bind(parentContainer),
            )
            if (forkedEm !== null) {
              isolatedContainer.register({ em: { resolve: () => forkedEm } })
            }
            subscriberResolve = isolatedContainer.resolve
            subscriberContainer = isolatedContainer
          } else {
            const forkedEm = tryForkEntityManager(resolver)
            if (forkedEm !== null) {
              subscriberResolve = <T = unknown>(name: string): T =>
                (name === 'em' ? forkedEm : resolver(name)) as T
            }
          }
        }

        try {
          await withModuleResourceUsage(
            {
              moduleId: subscriber.moduleId ?? inferModuleIdFromResourceId(subscriber.id),
              surface: 'subscriber',
              operation: `${event} -> ${subscriber.id ?? subscriber.event}`,
              resourceId: subscriber.id ?? subscriber.event,
            },
            () => invokeSubscriber(subscriber, payload, {
              resolve: subscriberResolve,
              container: subscriberContainer,
              eventName: event,
              tenantId: options?.tenantId ?? null,
              organizationId: options?.organizationId ?? null,
              eventScope: readSubscriberEventScope(options),
              ...(options?.causation ? { causation: options.causation } : {}),
              ...(hasDatabaseInferredTenant(options) ? databaseTenantInferred : {}),
            }),
          )
        } finally {
          if (scopeToDispose && typeof scopeToDispose.dispose === 'function') {
            try {
              await scopeToDispose.dispose()
            } catch (disposeError) {
              logger.warn('Failed to dispose queued subscriber child scope', {
                event,
                subscriberId: subscriber.id ?? subscriber.event,
                err: disposeError,
              })
              reportTelemetryError(disposeError, {
                module: 'events',
                code: 'events.subscriber_scope_dispose_failed',
                attributes: { event },
              })
            }
          }
        }
      }),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    )

    return settled.map((result, index) => {
      const subscriberId = subscribers[index].id ?? subscribers[index].event
      return result.status === 'rejected'
        ? { subscriberId, ok: false, error: result.reason }
        : { subscriberId, ok: true }
    })
  }

  /**
   * Registers a handler for an event. Pass `moduleId` whenever the subscribing
   * module is known (e.g. a module reacting to another module's event) so
   * resource-usage telemetry attributes the handler correctly instead of
   * guessing a module id from the event name.
   */
  function on(
    event: string,
    handler: SubscriberHandler,
    options?: { persistent?: boolean; moduleId?: string; id?: string },
  ): void {
    let bucket = listeners.get(event)
    if (!bucket) {
      bucket = new Set()
      listeners.set(event, bucket)
    }
    for (const existing of bucket) {
      if (
        existing.handler === handler
        && existing.id === options?.id
        && Boolean(existing.persistent) === Boolean(options?.persistent)
        && existing.moduleId === options?.moduleId
      ) {
        return
      }
    }
    const subscriber: RegisteredSubscriber = {
      id: options?.id,
      moduleId: options?.moduleId,
      event,
      handler,
      persistent: options?.persistent,
    }
    bucket.add(subscriber)
    if (options?.persistent) {
      persistentSubscribers.add(subscriber)
    }
  }

  /**
   * Registers multiple module subscribers at once.
   */
  function registerModuleSubscribers(subs: SubscriberDescriptor[]): void {
    for (const sub of subs) {
      on(sub.event, sub.handler, { persistent: sub.persistent, moduleId: sub.moduleId, id: sub.id })
    }
  }

  /**
   * Emits an event to all registered handlers.
   *
   * If `persistent: true`, also enqueues the event for async processing.
   */
  async function emit(
    event: string,
    payload: EventPayload,
    options?: EmitOptions
  ): Promise<void> {
    const callerOptions = options
    const execution = await resolveCurrentDatabaseExecutionContext()
<<<<<<< HEAD
=======
    const inferTenant = execution?.kind === 'tenant' && callerOptions?.tenantId === undefined
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    if (execution?.kind === 'tenant') {
      if (callerOptions?.tenantId != null && callerOptions.tenantId.toLowerCase() !== execution.tenantId) {
        throw new Error('[internal] Event tenant conflicts with its database invocation')
      }
      if (
        inferTenant
        && isBrowserBroadcastEvent(event)
        && !isPrivateCrossProcessBroadcastEvent(event)
      ) {
        const payloadTenantId = normalizePayloadScope((payload as Record<string, unknown>)?.tenantId)
        if (payloadTenantId && payloadTenantId.toLowerCase() !== execution.tenantId) {
          throw new Error('[internal] Event tenant conflicts with its database invocation')
        }
      }
    }
<<<<<<< HEAD
=======
    const scopedOptions: EmitOptions | undefined = inferTenant
      ? { ...callerOptions, tenantId: execution.tenantId, ...databaseTenantInferred }
      : callerOptions
    // Persist server-side provenance only for subscribers. Browser taps and
    // cross-process broadcasts retain the original caller's audience.
    const causation = getEventCausation()
    const subscriberOptions = causation ? { ...scopedOptions, causation } : scopedOptions
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    const validateInvocation = async (): Promise<void> => {
      if (!execution) return
      const current = await resolveCurrentDatabaseExecutionContext()
      if (!current || current.kind !== execution.kind || current.tenantId !== execution.tenantId) {
        throw new Error('[internal] Event database invocation changed during delivery')
      }
    }
    const runGlobalTaps = async (): Promise<void> => {
      const taps = getGlobalEventTaps()
      for (const tap of taps) {
        await validateInvocation()
        try {
          await Promise.resolve(tap(event, payload, callerOptions))
        } catch (error) {
          logger.error('Global tap error', { event, err: error })
          reportTelemetryError(error, {
            module: 'events',
            code: 'events.global_tap_failed',
            attributes: { event },
          })
        }
      }
    }

    // Resolved at call time, never hoisted. Private coordination always requires
    // trusted envelope scope and module provenance. Legacy declared browser events
    // may promote their typed scope for raw EventBus compatibility; tenant-managed
    // workflow adapters pass authoritative scope in options, which always wins over
    // payload values. Computing it lazily keeps the non-coalesced path resolving
    // scope at exactly the point it always did — after inline delivery — so an
    // event that did not opt in cannot observe this change at all.
    const publishToOtherProcesses = async (): Promise<void> => {
      await validateInvocation()
      const crossProcessOptions = resolveCrossProcessEmitOptions(event, payload, callerOptions)
      if (
        !shouldPublishCrossProcess(event)
        || !hasTrustedTenantScope(crossProcessOptions)
        || !isPrivateCrossProcessEventEmitter(event, crossProcessOptions?.emitterModuleId)
      ) return
      try {
        await publishCrossProcessEvent(event, payload, crossProcessOptions)
      } catch (error) {
        logger.error('Cross-process publish error', { event, err: error })
        reportTelemetryError(error, {
          module: 'events',
          code: 'events.cross_process_publish_failed',
          attributes: { event },
        })
      }
    }

    // Global taps are not a browser-only sink — `registerGlobalEventTap` is a
    // public export that any process-local listener can use (the create-app
    // template's qa-events route captures events for integration tests through
    // it, and third-party modules can too), not just the two SSE endpoints. What
    // both taps and the SSE bridges have in common is that neither carries domain
    // meaning on its own, so an opted-in event may coalesce this dispatch — and
    // with it every tap's delivery — without touching subscriber, webhook or
    // queue semantics below. A tap on a coalesced event sees the same suppressed,
    // trailing-flush-guaranteed stream the browser does, not one call per record.
    const coalesceBrowserDelivery = isCoalescedBroadcastEvent(event)
      && resolveBroadcastCoalesceIntervalMs() > 0
    if (coalesceBrowserDelivery) {
      await submitBroadcast(
        buildBroadcastCoalesceKey(event, payload, callerOptions),
        async () => {
          const broadcast = async () => {
            await runGlobalTaps()
            await publishToOtherProcesses()
          }
          if (execution) await runWithFreshDatabaseExecutionContext(execution, broadcast)
          else await broadcast()
        },
      )
    } else {
      await runGlobalTaps()
    }

    // Deliver to in-memory handlers first. Under single-delivery, persistent
    // subscribers are skipped inline on a persistent emit because the events
    // worker will dispatch them from the queue.
    //
    // `deliverInline: false` on a persistent emit is enqueue-only: skip inline
    // delivery entirely so a heavy persistent job runs solely in the events
    // worker, off the caller's request path (the queued enqueue below still
    // happens). Without this, a persistent emit dual-dispatches by default and
    // runs the subscriber inline in the caller's request too.
    const enqueueOnly = Boolean(callerOptions?.persistent) && callerOptions?.deliverInline === false
    // Read the mode once so the inline skip and the stamp below cannot disagree.
    const singleDelivery = isSingleDeliveryEnabled()
    const skipPersistentInline = callerOptions?.skipPersistentSubscribersInline === true
      || (Boolean(callerOptions?.persistent) && singleDelivery)
    let inlinePersistentFailed = false
    if (!enqueueOnly) {
      const delivered = await deliver(event, payload, options, skipPersistentInline, validateInvocation)
      inlinePersistentFailed = delivered.persistentFailures > 0
    }

    // Already dispatched with the taps when this event coalesces its browser
    // delivery; otherwise it publishes here, exactly where it always has.
    if (!coalesceBrowserDelivery) {
      await publishToOtherProcesses()
    }

    // If persistent, also enqueue for async processing
    if (callerOptions?.persistent) {
      await validateInvocation()
      const jobData: EventJobData = {
        event,
        payload,
        options,
        // Only record the inline run as complete when every persistent
        // subscriber actually succeeded. Inline delivery logs-and-continues, so a
        // handler that threw has no retry of its own; leaving the job unstamped
        // hands it to the worker, where a failure gets queue retry and
        // dead-lettering. Without this, flipping the flag off (which the
        // `mercato server` guard can do automatically) silently downgrades
        // persistent delivery to at-most-once.
        persistentDeliveredInline: !enqueueOnly && !skipPersistentInline && !inlinePersistentFailed,
      }
      if (isExternallyRoutedEvents()) {
        registerRoutedProducerShutdownHook()
        const producer = createRoutedQueueProducer<EventJobData>(EVENTS_QUEUE_NAME)
        await producer.enqueue(jobData, ...(callerOptions.enqueue ? [callerOptions.enqueue] : []))
      } else {
        const q = getQueue()
        await q.enqueue(jobData, ...(callerOptions.enqueue ? [callerOptions.enqueue] : []))
      }
    }
  }

  async function enqueueQueuedRetry(
    event: string,
    payload: EventPayload,
    options?: EmitOptions,
    targetSubscriberIds?: string[],
  ): Promise<void> {
    const jobData: EventJobData = {
      event,
      payload,
      options,
      persistentDeliveredInline: false,
      ...(Array.isArray(targetSubscriberIds) && targetSubscriberIds.length > 0 ? { targetSubscriberIds } : {}),
    }
    if (isExternallyRoutedEvents()) {
      registerRoutedProducerShutdownHook()
      const producer = createRoutedQueueProducer<EventJobData>(EVENTS_QUEUE_NAME)
      await producer.enqueue(jobData)
    } else {
      const q = getQueue()
      await q.enqueue(jobData)
    }
  }

  /**
   * Clears all events from the persistent queue.
   */
  async function clearQueue(): Promise<{ removed: number }> {
    if (isExternallyRoutedEvents()) {
      throw new QueueDriverError('unsupported_operation', { queueName: EVENTS_QUEUE_NAME })
    }
    const q = getQueue()
    return q.clear()
  }

  // Backward compatibility alias
  const emitEvent = emit

  return {
    emit,
    emitEvent, // Alias for backward compatibility
    on,
    registerModuleSubscribers,
    dispatchQueued,
    enqueueQueuedRetry,
    clearQueue,
  }
}
