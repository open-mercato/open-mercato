import {
  CalendarExpansionRestartRequiredError,
  CalendarProviderUnavailableError,
  CalendarVersionConflictError,
} from './errors'
import { isValidInstanceKey } from './instance-key'
import {
  isMinimalCancelledEvent,
  type CalendarProviderAdapter,
  type CalendarProviderAuthContext,
  type CalendarProviderContext,
  type CalendarProviderFactoryOptions,
  type CalendarProviderTransport,
  type NormalizedCalendarEvent,
  type OutboundCalendarEvent,
} from './types'

export type ConformanceTestFixtures = {
  /** Declare true for HTTP-backed adapters to run 5xx, network, timeout, deadline, and abort checks. */
  usesHttpTransport?: boolean
  authContext: Omit<CalendarProviderAuthContext, 'signal' | 'deadline'>
  externalCalendarId: string
  sampleOutboundEvent: OutboundCalendarEvent
  /** An unknown external event ID that does not exist on the provider. */
  unknownExternalId: string
  /** A known cancelled/trashed event ID that getEvent returns as cancelled (never null). */
  cancelledExternalId?: string
  /** An etag-only cancelled exception ID that getEvent returns as MinimalCancelledEvent. */
  minimalCancelledExternalId?: string
  /** Stale version string guaranteed to trigger CalendarVersionConflictError in patchEvent. */
  staleVersion: string
  /** Optional invalid/expired cursor state for listChanges to return fullResyncRequired. */
  staleCursorState: unknown
  /** Recurring series fixture for listInstances checks (multi-page expansion). */
  seriesFixture: {
    seriesExternalId: string
    from: Date
    to: Date
    /** A shifted `from` within the adapter's first grid cell to check non-final coveredUntil stability. */
    shiftedFromWithinCell?: Date
    expectedInstanceIds: string[]
    /** An expired or malformed pageState for listInstances. */
    stalePageState: unknown
    /** Optional max provider requests allowed per listInstances call (default 1). */
    maxRequestsPerCall?: number
  }
  /** Optional webhook notification test cases (required when capabilities.changeNotifications === true). */
  notificationFixtures?: {
    changes?: { headers: Record<string, string>; body: string; query?: string; expectedChannelId: string; expectedToken: string }
    sync?: { headers: Record<string, string>; body: string; query?: string }
    ignore?: { headers: Record<string, string>; body: string; query?: string }
    validation?: { headers: Record<string, string>; body: string; query?: string; expectedStatus: number }
  }
  /** Optional base transport for HTTP adapters that replays recorded fixtures. */
  baseTransport?: CalendarProviderTransport
}

type JestDescribe = (name: string, fn: () => void) => void
type JestTest = (name: string, fn: () => Promise<void> | void) => void

function makeCtx(
  fixtures: ConformanceTestFixtures,
  overrides?: Partial<CalendarProviderContext>,
): CalendarProviderContext {
  const controller = new AbortController()
  return {
    ...fixtures.authContext,
    externalCalendarId: fixtures.externalCalendarId,
    signal: controller.signal,
    deadline: Date.now() + 30_000,
    ...overrides,
  }
}

function assertCondition(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`[conformance] ${message}`)
  }
}

/**
 * Shared conformance suite (`calendar-provider.v1`) that EVERY calendar provider
 * adapter package MUST execute in its unit tests.
 */
export function runCalendarProviderConformanceSuite(
  suiteName: string,
  createAdapter: (options?: CalendarProviderFactoryOptions) => CalendarProviderAdapter,
  fixtures: ConformanceTestFixtures,
): void {
  const describeFn = (globalThis as { describe?: JestDescribe }).describe
  const itFn = (globalThis as { it?: JestTest }).it
  if (!describeFn || !itFn) {
    throw new Error('[internal] runCalendarProviderConformanceSuite must be called inside a Jest test runner')
  }

  const noopSleep = async () => {}
  const makeAdapter = (transport?: CalendarProviderTransport) =>
    createAdapter({
      transport: transport ?? fixtures.baseTransport,
      sleep: noopSleep,
    })

  describeFn(`CalendarProviderAdapter conformance (${suiteName})`, () => {
    itFn('resolves primary calendar and validates providerStateSchema', async () => {
      const adapter = makeAdapter()
      const ctx = makeCtx(fixtures)
      const primary = await adapter.resolvePrimaryCalendar(ctx)
      assertCondition(typeof primary.externalCalendarId === 'string' && primary.externalCalendarId.length > 0, 'resolvePrimaryCalendar must return non-empty externalCalendarId')
      assertCondition(primary.timezone === null || typeof primary.timezone === 'string', 'resolvePrimaryCalendar.timezone must be string | null')
    })

    itFn('supports idempotent insertEvent per idempotencyKey and creates distinct events for new generations', async () => {
      const adapter = makeAdapter()
      const ctx = makeCtx(fixtures)
      const keyGen0 = '11111111-1111-4111-8111-111111111111:0'
      const keyGen1 = '11111111-1111-4111-8111-111111111111:1'

      const first = await adapter.insertEvent(ctx, {
        idempotencyKey: keyGen0,
        event: fixtures.sampleOutboundEvent,
        requestConference: Boolean(adapter.capabilities.conference),
        notifyAttendees: false,
      })
      const duplicate = await adapter.insertEvent(ctx, {
        idempotencyKey: keyGen0,
        event: fixtures.sampleOutboundEvent,
        requestConference: Boolean(adapter.capabilities.conference),
        notifyAttendees: false,
      })
      assertCondition(first.externalId === duplicate.externalId, 'insertEvent must be idempotent for identical idempotencyKey')
      assertCondition(isValidInstanceKey(first.instanceKey), `insertEvent returned invalid instanceKey: ${first.instanceKey}`)

      if (adapter.capabilities.conference) {
        assertCondition(
          first.conference !== null && (Boolean(first.conference.url) || first.conference.pending),
          'insertEvent must honour requestConference when capabilities.conference is non-null',
        )
      }
      if (typeof adapter.predictIcalUid === 'function' && first.icalUid) {
        assertCondition(
          adapter.predictIcalUid(keyGen0) === first.icalUid,
          `predictIcalUid(${keyGen0})=${adapter.predictIcalUid(keyGen0)} did not match returned icalUid=${first.icalUid}`,
        )
      }

      const nextGen = await adapter.insertEvent(ctx, {
        idempotencyKey: keyGen1,
        event: fixtures.sampleOutboundEvent,
        requestConference: false,
        notifyAttendees: false,
      })
      assertCondition(nextGen.externalId !== first.externalId, 'insertEvent with a new generation must create a distinct event')
    })

    itFn('throws CalendarVersionConflictError on stale expectedVersion in patchEvent', async () => {
      const adapter = makeAdapter()
      const ctx = makeCtx(fixtures)
      const created = await adapter.insertEvent(ctx, {
        idempotencyKey: '22222222-2222-4222-8222-222222222222:0',
        event: fixtures.sampleOutboundEvent,
        requestConference: false,
        notifyAttendees: false,
      })

      let threwConflict = false
      try {
        await adapter.patchEvent(ctx, {
          externalId: created.externalId,
          expectedVersion: fixtures.staleVersion,
          event: { ...fixtures.sampleOutboundEvent, title: 'Updated Title' },
          notifyAttendees: false,
        })
      } catch (err) {
        threwConflict = err instanceof CalendarVersionConflictError
      }
      assertCondition(threwConflict, 'patchEvent with stale expectedVersion must throw CalendarVersionConflictError')
    })

    itFn('returns null from getEvent for unknown/deleted events and preserves cancelled copies', async () => {
      const adapter = makeAdapter()
      const ctx = makeCtx(fixtures)
      const missing = await adapter.getEvent(ctx, fixtures.unknownExternalId)
      assertCondition(missing === null, 'getEvent must return null (never throw) for unknown/404/410 event')

      if (fixtures.cancelledExternalId) {
        const cancelled = await adapter.getEvent(ctx, fixtures.cancelledExternalId)
        assertCondition(cancelled !== null && cancelled.status === 'cancelled', 'getEvent must return cancelled copy (never null) for trashed event')
      }

      if (fixtures.minimalCancelledExternalId) {
        const minimal = await adapter.getEvent(ctx, fixtures.minimalCancelledExternalId)
        assertCondition(isMinimalCancelledEvent(minimal), 'getEvent must return MinimalCancelledEvent when response lacks full event fields')
      }
    })

    itFn('resolves cancelEvent and deleteEvent cleanly on not-found/gone events', async () => {
      const adapter = makeAdapter()
      const ctx = makeCtx(fixtures)

      const cancelMissing = await adapter.cancelEvent(ctx, {
        externalId: fixtures.unknownExternalId,
        notifyAttendees: false,
      })
      assertCondition(cancelMissing === null, 'cancelEvent on unknown/gone event must resolve to null')

      await adapter.deleteEvent(ctx, {
        externalId: fixtures.unknownExternalId,
        notifyAttendees: false,
      })

      const created = await adapter.insertEvent(ctx, {
        idempotencyKey: '33333333-3333-4333-8333-333333333333:0',
        event: fixtures.sampleOutboundEvent,
        requestConference: false,
        notifyAttendees: false,
      })
      const cancelled = await adapter.cancelEvent(ctx, {
        externalId: created.externalId,
        notifyAttendees: false,
      })
      assertCondition(
        cancelled === null || cancelled.status === 'cancelled',
        'cancelEvent must return cancelled event or null',
      )
      await adapter.deleteEvent(ctx, {
        externalId: created.externalId,
        notifyAttendees: false,
      })
    })

    itFn('reports fullResyncRequired on stale cursor state in listChanges and validates instanceKeys', async () => {
      const adapter = makeAdapter()
      const ctx = makeCtx(fixtures)
      const stale = await adapter.listChanges(ctx, {
        state: fixtures.staleCursorState,
        pageState: null,
        mode: 'incremental',
        horizon: { from: fixtures.seriesFixture.from, to: fixtures.seriesFixture.to },
      })
      assertCondition(stale.fullResyncRequired === true, 'listChanges must return fullResyncRequired: true for stale/invalid cursor state')

      const full = await adapter.listChanges(ctx, {
        state: null,
        pageState: null,
        mode: 'full',
        horizon: { from: fixtures.seriesFixture.from, to: fixtures.seriesFixture.to },
      })
      for (const evt of full.events) {
        if (!isMinimalCancelledEvent(evt)) {
          assertCondition(isValidInstanceKey(evt.instanceKey), `listChanges returned invalid instanceKey: ${evt.instanceKey}`)
        }
      }
    })

    itFn('pages listInstances with at most 1 provider request per call, non-decreasing coveredUntil reaching to, nothing past to, and handles stale pageState', async () => {
      let requestCount = 0
      const countingTransport: CalendarProviderTransport | undefined = fixtures.baseTransport
        ? async (input, init) => {
            requestCount += 1
            return fixtures.baseTransport!(input, init)
          }
        : undefined
      const adapter = makeAdapter(countingTransport)
      const ctx = makeCtx(fixtures)
      const { seriesExternalId, from, to, expectedInstanceIds, stalePageState } = fixtures.seriesFixture
      const maxPerCall = fixtures.seriesFixture.maxRequestsPerCall ?? 1

      const collected = new Map<string, NormalizedCalendarEvent>()
      const nonFinalCovered: number[] = []
      let pageState: unknown | null = null
      let prevCoveredMs = -Infinity
      let guard = 0

      while (guard < 100) {
        guard += 1
        const before = requestCount
        const page = await adapter.listInstances(ctx, { seriesExternalId, from, to, pageState })
        const used = requestCount - before
        if (countingTransport) {
          assertCondition(used <= maxPerCall, `listInstances made ${used} provider requests in one call (max ${maxPerCall})`)
        }
        const coveredMs = page.coveredUntil.getTime()
        assertCondition(coveredMs >= prevCoveredMs, `coveredUntil moved backwards: ${page.coveredUntil.toISOString()}`)
        prevCoveredMs = coveredMs

        for (const inst of page.instances) {
          if (!isMinimalCancelledEvent(inst)) {
            assertCondition(isValidInstanceKey(inst.instanceKey), `invalid instanceKey: ${inst.instanceKey}`)
            assertCondition(new Date(inst.start).getTime() < to.getTime(), `instance returned at/past horizon to: ${inst.start}`)
            collected.set(inst.externalId, inst)
          }
        }

        if (page.nextPageState === null) {
          assertCondition(coveredMs === to.getTime(), `final listInstances page must have coveredUntil === to (got ${page.coveredUntil.toISOString()})`)
          break
        } else {
          nonFinalCovered.push(coveredMs)
          // Round-trip through JSON to verify persistence safety
          pageState = JSON.parse(JSON.stringify(page.nextPageState))
        }
      }

      for (const expectedId of expectedInstanceIds) {
        assertCondition(collected.has(expectedId), `listInstances missed expected instance ${expectedId}`)
      }

      if (fixtures.seriesFixture.shiftedFromWithinCell && nonFinalCovered.length > 0) {
        const shiftedNonFinal: number[] = []
        let shiftedState: unknown | null = null
        let shiftedGuard = 0
        while (shiftedGuard < 100) {
          shiftedGuard += 1
          const page = await adapter.listInstances(ctx, {
            seriesExternalId,
            from: fixtures.seriesFixture.shiftedFromWithinCell,
            to,
            pageState: shiftedState,
          })
          if (page.nextPageState === null) break
          shiftedNonFinal.push(page.coveredUntil.getTime())
          shiftedState = JSON.parse(JSON.stringify(page.nextPageState))
        }
        assertCondition(
          JSON.stringify(shiftedNonFinal) === JSON.stringify(nonFinalCovered),
          'non-final coveredUntil values must be stable across restarts with from shifted within a grid cell',
        )
      }

      let staleHandled = false
      try {
        const res = await adapter.listInstances(ctx, {
          seriesExternalId,
          from,
          to,
          pageState: stalePageState,
        })
        staleHandled = res.restartedSlice === true
      } catch (err) {
        staleHandled = err instanceof CalendarExpansionRestartRequiredError
      }
      assertCondition(
        staleHandled,
        'listInstances with stale/malformed pageState must throw CalendarExpansionRestartRequiredError or return restartedSlice: true',
      )
    })

    if (fixtures.notificationFixtures) {
      itFn('parses provider webhook notification shapes consistently', () => {
        const adapter = makeAdapter()
        if (!adapter.capabilities.changeNotifications) return
        assertCondition(typeof adapter.parseNotification === 'function', 'parseNotification must be implemented')

        const nf = fixtures.notificationFixtures!
        if (nf.changes) {
          const parsed = adapter.parseNotification!({
            headers: new Headers(nf.changes.headers),
            body: nf.changes.body,
            query: new URLSearchParams(nf.changes.query ?? ''),
          })
          assertCondition(parsed.kind === 'changes', `expected changes, got ${parsed.kind}`)
          if (parsed.kind === 'changes') {
            assertCondition(
              parsed.items.some((i) => i.channelId === nf.changes!.expectedChannelId && i.token === nf.changes!.expectedToken),
              'parsed notification items did not match expected channelId/token',
            )
          }
        }
        if (nf.sync) {
          const parsed = adapter.parseNotification!({
            headers: new Headers(nf.sync.headers),
            body: nf.sync.body,
            query: new URLSearchParams(nf.sync.query ?? ''),
          })
          assertCondition(parsed.kind === 'sync', `expected sync, got ${parsed.kind}`)
        }
        if (nf.ignore) {
          const parsed = adapter.parseNotification!({
            headers: new Headers(nf.ignore.headers),
            body: nf.ignore.body,
            query: new URLSearchParams(nf.ignore.query ?? ''),
          })
          assertCondition(parsed.kind === 'ignore', `expected ignore, got ${parsed.kind}`)
        }
        if (nf.validation) {
          const parsed = adapter.parseNotification!({
            headers: new Headers(nf.validation.headers),
            body: nf.validation.body,
            query: new URLSearchParams(nf.validation.query ?? ''),
          })
          assertCondition(parsed.kind === 'validation', `expected validation, got ${parsed.kind}`)
          if (parsed.kind === 'validation') {
            assertCondition(parsed.response.status === nf.validation.expectedStatus, 'validation status mismatch')
          }
        }
      })
    }

    if (fixtures.usesHttpTransport) {
      itFn('maps persistent 5xx, network, and timeout transport failures to CalendarProviderUnavailableError', async () => {
        const scenarios: Array<{ name: string; transport: CalendarProviderTransport }> = [
          {
            name: '5xx',
            transport: async () => new Response('service unavailable', { status: 503 }),
          },
          {
            name: 'network',
            transport: async () => {
              throw new TypeError('fetch failed')
            },
          },
          {
            name: 'timeout',
            transport: async () => {
              throw new DOMException('timed out', 'TimeoutError')
            },
          },
        ]

        for (const scenario of scenarios) {
          const adapter = makeAdapter(scenario.transport)
          const ctx = makeCtx(fixtures)
          let mapped = false
          try {
            await adapter.resolvePrimaryCalendar(ctx)
          } catch (err) {
            mapped = err instanceof CalendarProviderUnavailableError
          }
          assertCondition(mapped, `transport failure "${scenario.name}" must map to CalendarProviderUnavailableError`)
        }
      })

      itFn('clamps stalled requests to ctx.deadline and maps ctx.signal abort to CalendarProviderUnavailableError', async () => {
        const stalledTransport: CalendarProviderTransport = (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const sig = init?.signal
            if (!sig) return
            if (sig.aborted) {
              reject(sig.reason ?? new DOMException('aborted', 'AbortError'))
              return
            }
            sig.addEventListener('abort', () => {
              reject(sig.reason ?? new DOMException('aborted', 'AbortError'))
            })
          })

        const adapter = makeAdapter(stalledTransport)

        // Deadline test (~200ms)
        const start = Date.now()
        let deadlineMapped = false
        try {
          await adapter.resolvePrimaryCalendar(
            makeCtx(fixtures, { deadline: start + 200 }),
          )
        } catch (err) {
          deadlineMapped = err instanceof CalendarProviderUnavailableError
        }
        const elapsed = Date.now() - start
        assertCondition(deadlineMapped, 'deadline expiration must reject with CalendarProviderUnavailableError')
        assertCondition(elapsed < 1500, `deadline rejection took too long (${elapsed}ms)`)

        // Explicit ctx.signal abort test
        const abortController = new AbortController()
        setTimeout(() => abortController.abort(), 50)
        let abortMapped = false
        try {
          await adapter.resolvePrimaryCalendar(
            makeCtx(fixtures, { signal: abortController.signal, deadline: Date.now() + 10_000 }),
          )
        } catch (err) {
          abortMapped = err instanceof CalendarProviderUnavailableError
        }
        assertCondition(abortMapped, 'ctx.signal abort must reject with CalendarProviderUnavailableError')
      })
    }
  })
}
