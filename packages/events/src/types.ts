/**
 * Events Package Type Definitions
 *
 * Provides type-safe abstractions for the event bus system.
 */
import type { ScopedResolveContainer } from '@open-mercato/shared/lib/di/scopedContainer'

// ============================================================================
// Core Types
// ============================================================================

/** Payload type for events - can be any value */
export type EventPayload = unknown

/** Metadata for subscriber definitions */
export type SubscriberMeta = {
  /** Event name to subscribe to */
  event: string
  /** Optional unique identifier for the subscriber */
  id?: string
}

/** Context passed to event handlers */
export type SubscriberContext = {
  /** DI container resolve function */
  resolve: <T = unknown>(name: string) => T
  /** Event name (useful for wildcard handlers to know which event was triggered) */
  eventName?: string
  /** Trusted tenant scope attached by the event emitter */
  tenantId?: string | null
  /** Trusted organization scope attached by the event emitter */
  organizationId?: string | null
  /**
   * The REAL container backing `resolve`, when the caller that built/dispatched on
   * this bus has one — never a `{ resolve }`-only shim. #8268 review Major 1
   * (re-review): a handler that calls into command-bus code expecting
   * `.register(...)` support (several command phases override the trusted `auth`
   * scope for nested resolution, e.g. before resolving `promotionsService`) needs
   * the SAME container object a module's `register(container)` call closed over —
   * a local resolver overlay's `.register()` only shadows resolution for its OWN
   * direct callers, never for an already-constructed dependent service holding its
   * own reference to the original container. Optional and additive: a subscriber
   * that does not need `.register()` ignores this field entirely.
   *
   * Lifetime: inline delivery hands the container of the caller that resolved the
   * bus (the current request or job container, never the one that ran `bootstrap`
   * unless the emit came through the global bus outside any request or job). The
   * emitter and every other inline subscriber share it, so a `.register()` made
   * there outlives the handler for the rest of that request. Queued delivery hands
   * the same job container to every subscriber of the event. Those subscribers run
   * concurrently. Change a registration only if the change is safe for the entire job.
   */
  container?: ScopedResolveContainer
  /** Present when the emitter supplies tenant scope. An omitted organization can represent a tenant-wide job. */
  eventScope?: Readonly<{
    tenantId: string | null
    organizationId?: string | null
    allowAllTenants?: boolean
  }>
}

/** Event handler function signature */
export type SubscriberHandler = (
  payload: EventPayload,
  ctx: SubscriberContext
) => Promise<void> | void

/** Full descriptor for a module subscriber */
export type SubscriberDescriptor = {
  /** Unique identifier for this subscriber */
  id: string
  /** Owning module id, when the subscriber comes from module discovery */
  moduleId?: string
  /** Event name to subscribe to */
  event: string
  /**
   * Whether this subscriber is dispatched through the persistent events queue
   * (events worker) rather than inline. Consulted by the `OM_EVENTS_SINGLE_DELIVERY`
   * single-delivery path to decide which subscribers run inline vs in the worker.
   */
  persistent?: boolean
  /** Handler function */
  handler: SubscriberHandler
}

/** Outcome of one subscriber run during a queued dispatch */
export type QueuedDispatchResult = {
  /** Subscriber id, falling back to its registered event pattern when unnamed */
  subscriberId: string
  /**
   * Whether the handler settled successfully. This is the authoritative outcome:
   * a handler can reject with `undefined` (`throw undefined`, `Promise.reject()`),
   * so `error` alone cannot distinguish failure from success.
   */
  ok: boolean
  /** The rejection reason when `ok` is false. May itself be `undefined`. */
  error?: unknown
}

// ============================================================================
// Event Bus Types
// ============================================================================

/** Options for emitting events */
export type EmitOptions = {
  /** Optional persistent-queue identity and publication deadline; does not change inline delivery. */
  enqueue?: { jobId?: string; timeoutMs?: number }
  /** If true, the event will be persisted to a queue for async processing */
  persistent?: boolean
  /**
   * Controls inline in-memory delivery on a persistent emit. Defaults to `true`,
   * which preserves the legacy dual-dispatch behavior (subscribers run inline AND
   * the event is enqueued for the worker). Set to `false` to ENQUEUE-ONLY: inline
   * delivery is skipped entirely and the events worker is the sole dispatcher.
   *
   * Use this to hand a heavy persistent job (e.g. a full query-index rebuild) to
   * the durable queue without running it on the caller's request path. Has no
   * effect unless `persistent: true`. Ephemeral subscribers to the event will not
   * run inline either, so only use it for events whose subscribers are all
   * worker-dispatched (`persistent: true`).
   */
  deliverInline?: boolean
  /**
   * Skips every process-local delivery path (global taps, broadcasts, and
   * subscribers) while still enqueueing a persistent event. This is intended
   * for callers that must durably enqueue before releasing database locks and
   * will perform the matching inline-only emit after commit.
   */
  skipInlineDispatch?: boolean
  /**
   * Skips subscribers registered as persistent during inline delivery while
   * preserving ephemeral subscribers, global taps, and broadcast delivery.
   * Persistent emits still enqueue those subscribers for worker dispatch.
   */
  skipPersistentSubscribersInline?: boolean
  /** Trusted tenant scope for subscribers that must not rely on payload scope */
  tenantId?: string | null
  /** Explicitly authorizes an all-tenant maintenance event when tenantId is null. */
  allowAllTenants?: boolean
  /** Trusted organization scope for subscribers that must not rely on payload scope */
  organizationId?: string | null
  /**
   * Trusted multi-organization audience for subscribers that must not rely on
   * payload scope. Mirrors the SSE audience contract where a clientBroadcast
   * event may target several organizations at once.
   */
  organizationIds?: string[] | null
  /**
   * Module provenance stamped by `createModuleEvents` for private
   * cross-process coordination events. Never derive this from payload data.
   * @internal
   */
  emitterModuleId?: string
  /** Opt-in path for callers that need inline subscriber failures to reject the emit. */
  rethrowHandlerErrors?: boolean
}

/** Options for creating an event bus */
export type CreateBusOptions = {
  /** DI container resolve function */
  resolve: <T = unknown>(name: string) => T
  /**
   * The REAL container `resolve` was bound from, when the caller has one. Handed
   * to inline subscribers via `SubscriberContext.container` (see its own doc for
   * why a bound resolve function alone cannot support `.register()` overrides and
   * for its lifetime). `bootstrap` passes the resolving caller's container, so a
   * bus replayed into a later request never hands out an earlier request's one.
   */
  container?: ScopedResolveContainer
  /** Queue strategy for persistent events: 'local' (file-based) or 'async' (BullMQ) */
  queueStrategy?: 'local' | 'async'
}

/**
 * Main EventBus interface.
 *
 * The event bus handles:
 * - In-memory event delivery to registered handlers
 * - Optional persistence of events to a queue for async processing
 */
export interface EventBus {
  /**
   * Emit an event to all registered handlers.
   *
   * @param event - Event name
   * @param payload - Event payload data
   * @param options - Emit options
   *
   * @example
   * ```typescript
   * // Immediate delivery only
   * await bus.emit('user.created', { userId: '123' })
   *
   * // Immediate delivery + queue for async processing
   * await bus.emit('order.placed', { orderId: '456' }, { persistent: true })
   * ```
   */
  emit(event: string, payload: EventPayload, options?: EmitOptions): Promise<void>

  /**
   * Register a handler for an event.
   *
   * @param event - Event name to listen for
   * @param handler - Handler function
   * @param options - Optional registration options. `persistent: true` marks the
   *   handler as worker-dispatched so the single-delivery path skips it inline.
   *   `moduleId` attributes module-resource-usage telemetry for this handler to
   *   the given module; without it, telemetry falls back to guessing a module id
   *   from the event name, which is wrong for cross-module subscribers (e.g. a
   *   module reacting to another module's event). Pass it whenever the
   *   subscribing module is known.
   */
  on(event: string, handler: SubscriberHandler, options?: { persistent?: boolean; moduleId?: string; id?: string }): void

  /**
   * Register multiple module subscribers at once.
   *
   * @param subs - Array of subscriber descriptors
   */
  registerModuleSubscribers(subs: SubscriberDescriptor[]): void

  /**
   * Dispatch a queued event to the subscribers the events worker owns.
   *
   * Optional so this stays an ADDITIVE-ONLY change to a contract surface
   * (`BACKWARD_COMPATIBILITY.md`): a custom `EventBus` written before this
   * release still satisfies the interface. The events worker runtime-guards for
   * it and throws an actionable error when it is absent, so the fail-loud
   * behaviour does not depend on the type.
   *
   * Selects every subscriber whose registered pattern matches `event` and is
   * marked `persistent`, so wildcard (`event: '*'`) persistent subscribers are
   * reached. The selection does not depend on `OM_EVENTS_SINGLE_DELIVERY`:
   * whether inline delivery already ran is carried by the job's
   * `persistentDeliveredInline` stamp, so a producer and a worker that disagree
   * about the flag still agree about the job.
   *
   * Unlike inline delivery, handler failures are returned rather than swallowed:
   * the caller aggregates them and throws so the queue can retry the job.
   *
   * @param event - Event name from the queued job
   * @param payload - Event payload data
   * @param options - Trusted scope recorded on the queued job
   * @param resolve - DI resolver handed to the dispatched subscribers, defaulting
   *   to the one the bus was created with. The events worker passes its per-job
   *   `ctx.resolve`, so subscribers bind to the container that job runs in rather
   *   than the one that happened to build the bus. That distinction only bites
   *   under `OM_BOOTSTRAP_CACHE`, where the cached bus is replayed into later
   *   request containers while its captured resolver stays bound to the first —
   *   but the worker already holds the correct handle, so there is no reason to
   *   depend on the two coinciding.
   * @param container - The REAL container `resolve` is bound from, when the
   *   caller has one (see `SubscriberContext.container`). The events worker
   *   passes its per-job container alongside `ctx.resolve`. A container without
   *   `resolve` also supplies the resolver; a foreign `resolve` without a
   *   container leaves `SubscriberContext.container` unset rather than pairing
   *   it with the bus's container.
   * @returns One entry per dispatched subscriber, `error` set on failure
   */
  dispatchQueued?(
    event: string,
    payload: EventPayload,
    options?: EmitOptions,
    resolve?: <T = unknown>(name: string) => T,
    container?: ScopedResolveContainer,
    targetSubscriberIds?: string[],
  ): Promise<QueuedDispatchResult[]>

  /**
   * Enqueue a targeted retry job for specific failed persistent subscriber IDs so
   * already-succeeded sibling subscribers (such as outbound webhooks or workflows)
   * are not replayed on retry.
   */
  enqueueQueuedRetry?(
    event: string,
    payload: EventPayload,
    options?: EmitOptions,
    targetSubscriberIds?: string[],
  ): Promise<void>

  /**
   * Clear all events from the persistent queue.
   *
   * @returns Count of removed events
   */
  clearQueue(): Promise<{ removed: number }>

  /**
   * Alias for emit() for backward compatibility.
   * @deprecated Use emit() instead
   */
  emitEvent(event: string, payload: EventPayload, options?: EmitOptions): Promise<void>
}

// ============================================================================
// Legacy Types (for backwards compatibility)
// ============================================================================

/** @deprecated Use QueuedJob from @open-mercato/queue instead */
export type QueuedEvent = {
  id: number
  event: string
  payload: EventPayload
  persistent?: boolean
  createdAt: string
}

/** @deprecated Use EventBus interface instead */
export type EventStrategy = {
  emit: (evt: Omit<QueuedEvent, 'id' | 'createdAt'> & { createdAt?: string }) => Promise<void>
  on: (event: string, handler: SubscriberHandler) => void
  registerModuleSubscribers: (subs: SubscriberDescriptor[]) => void
  processOffline: (opts?: { limit?: number }) => Promise<{ processed: number; lastId?: number }>
  clearQueue: () => Promise<{ removed: number }>
  clearProcessed: () => Promise<{ removed: number; lastId?: number }>
}
