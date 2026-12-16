import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  isEventTransportError,
  type EventTransportDefinition,
  type EventTransportEdition,
  type EventTransportRuntime,
  type EventTransportState,
} from './types'

export interface EventTransportConformanceOptions {
  definition: EventTransportDefinition
  expectedId: string
  expectedPackageName: string
  expectedEdition: EventTransportEdition
  createSettings: () => unknown
  env?: Record<string, string | undefined>
  /** When false, skips publish/subscribe round-trip assertions (for offline unit tests). */
  exerciseRoundTrip?: boolean
  /** Optional hook called after subscribe() if the test harness needs to simulate an inbound frame. */
  deliverMessage?: (serializedEnvelope: string) => Promise<void> | void
}

export interface EventTransportConformanceResult {
  providerId: string
  packageName: string
  namespace: string
  roundTripVerified: boolean
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[event-transport-conformance] ${message}`)
  }
}

/**
 * Verifies a provider package satisfies the `@open-mercato/events/transport` v1 contract.
 * Can be called inside any Jest/Node test suite for first-party or partner transport packages.
 */
export async function verifyEventTransportConformance(
  options: EventTransportConformanceOptions,
): Promise<EventTransportConformanceResult> {
  const { definition } = options
  assert(
    definition.contractVersion === EVENT_TRANSPORT_CONTRACT_VERSION,
    `Expected contractVersion ${EVENT_TRANSPORT_CONTRACT_VERSION}, received ${String(definition.contractVersion)}`,
  )
  assert(
    definition.id === options.expectedId,
    `Expected provider id "${options.expectedId}", received "${definition.id}"`,
  )
  assert(
    definition.packageName === options.expectedPackageName,
    `Expected packageName "${options.expectedPackageName}", received "${definition.packageName}"`,
  )
  assert(
    definition.edition === options.expectedEdition,
    `Expected edition "${options.expectedEdition}", received "${definition.edition}"`,
  )
  assert(
    typeof definition.packageVersion === 'string' && definition.packageVersion.trim().length > 0,
    'Expected non-empty packageVersion',
  )
  assert(
    typeof definition.createTransport === 'function',
    'Expected createTransport to be a function',
  )

  const runtime: EventTransportRuntime = await definition.createTransport({
    settings: options.createSettings(),
    env: options.env,
  })

  try {
    assert(runtime.id === options.expectedId, `Expected runtime.id "${options.expectedId}", received "${runtime.id}"`)
    assert(
      typeof runtime.namespace === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(runtime.namespace),
      `Expected valid non-empty runtime.namespace, received "${String(runtime.namespace)}"`,
    )
    assert(typeof runtime.publish === 'function', 'Expected runtime.publish to be a function')
    assert(typeof runtime.subscribe === 'function', 'Expected runtime.subscribe to be a function')
    assert(typeof runtime.healthcheck === 'function', 'Expected runtime.healthcheck to be a function')
    assert(typeof runtime.close === 'function', 'Expected runtime.close to be a function')

    let roundTripVerified = false
    if (options.exerciseRoundTrip !== false) {
      const received: string[] = []
      const observedStates: EventTransportState[] = []
      const handle = await runtime.subscribe({
        onMessage: (serialized) => {
          received.push(serialized)
        },
        onStateChange: (next) => {
          observedStates.push(next)
        },
      })
      try {
        assert(
          handle.state === 'ready' || handle.state === 'unavailable',
          `Invalid subscription state: ${String(handle.state)}`,
        )
        const health = await runtime.healthcheck({ timeoutMs: 3_000 })
        assert(
          health.state === 'ready' || health.state === 'unavailable',
          `Invalid healthcheck state: ${String(health.state)}`,
        )

        const envelope = JSON.stringify({
          event: 'conformance.ping',
          payload: { ok: true },
          originPid: process.pid,
          originInstanceId: 'conformance-publisher',
        })
        if (options.deliverMessage) {
          await options.deliverMessage(envelope)
        } else {
          await runtime.publish(envelope, { timeoutMs: 3_000 })
        }

        const deadline = Date.now() + 3_000
        while (received.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        assert(received.includes(envelope), 'Expected subscribed listener to receive published envelope')
        roundTripVerified = true
      } finally {
        await handle.unsubscribe()
      }
      assert(
        observedStates.every((state) => state === 'ready' || state === 'unavailable'),
        'Observed invalid state transition value',
      )
    }

    await runtime.close()
    // Terminal close must be idempotent.
    await runtime.close()

    const postCloseHealth = await runtime.healthcheck({ timeoutMs: 1_000 })
    assert(
      postCloseHealth.state === 'unavailable',
      `Expected healthcheck state "unavailable" after close(), received "${postCloseHealth.state}"`,
    )

    let publishRejected = false
    try {
      await runtime.publish('{"event":"conformance.after_close"}', { timeoutMs: 1_000 })
    } catch (error) {
      publishRejected = isEventTransportError(error)
    }
    assert(publishRejected, 'Expected publish() after close() to reject with EventTransportError')

    return {
      providerId: runtime.id,
      packageName: definition.packageName,
      namespace: runtime.namespace,
      roundTripVerified,
    }
  } finally {
    await runtime.close().catch(() => undefined)
  }
}
