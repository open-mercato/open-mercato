const mockGetCustomerAuthFromRequest = jest.fn(async () => ({
  tenantId: 't1',
  orgId: 'o1',
  sub: 'c1',
  sid: 's1',
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  defineEventTransportRegistration,
  initializeEventTransports,
  resetEventTransportRuntimeForTests,
  type EventTransportState,
} from '@open-mercato/events/transport'
import { GET } from '../stream'

describe('Portal SSE stream — browser event transport 503 and disconnect recovery', () => {
  const originalEnv = { ...process.env }

  beforeEach(async () => {
    jest.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.OM_BROWSER_EVENT_TRANSPORT
    await resetEventTransportRuntimeForTests()
  })

  afterEach(async () => {
    await resetEventTransportRuntimeForTests()
    process.env = { ...originalEnv }
  })

  it('closes active portal streams on unavailability, returns 503 while down, and resumes 200 on recovery', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/portal-sse-transport'
    let state: EventTransportState = 'ready'
    let notifyState: ((next: EventTransportState, reason?: string) => void) | null = null

    await initializeEventTransports([
      defineEventTransportRegistration({
        packageMetadata: {
          name: '@test/portal-sse-transport',
          version: '1.0.0',
          openMercato: {
            eventTransport: {
              contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
              id: 'test/portal-sse-transport',
              edition: 'oss',
            },
          },
        },
        load: async () => ({
          id: 'test/portal-sse-transport',
          packageName: '@test/portal-sse-transport',
          contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
          packageVersion: '1.0.0',
          edition: 'oss',
          createTransport: () => ({
            id: 'test/portal-sse-transport',
            namespace: 'test',
            publish: async () => undefined,
            subscribe: async ({ onStateChange }) => {
              notifyState = onStateChange
              return {
                get state() {
                  return state
                },
                unsubscribe: async () => {
                  notifyState = null
                },
              }
            },
            healthcheck: async () => ({ state }),
            close: async () => undefined,
          }),
        }),
      }),
    ])

    const openController = new AbortController()
    const openResponse = await GET(
      new Request('http://localhost/api/customer_accounts/portal/events/stream', { signal: openController.signal }),
    )
    expect(openResponse.status).toBe(200)
    const reader = openResponse.body!.getReader()
    const connectedChunk = await reader.read()
    expect(new TextDecoder().decode(connectedChunk.value)).toBe(': connected\n\n')

    // Transport disconnects -> active portal SSE stream closes and new requests return 503
    state = 'unavailable'
    notifyState?.('unavailable', 'broker_disconnected')

    const closedRead = await reader.read()
    expect(closedRead.done).toBe(true)

    const unavailableResponse = await GET(
      new Request('http://localhost/api/customer_accounts/portal/events/stream'),
    )
    expect(unavailableResponse.status).toBe(503)

    // Transport recovers -> portal SSE accepts connections again
    state = 'ready'
    notifyState?.('ready')

    const recoveredController = new AbortController()
    const recoveredResponse = await GET(
      new Request('http://localhost/api/customer_accounts/portal/events/stream', { signal: recoveredController.signal }),
    )
    expect(recoveredResponse.status).toBe(200)
    recoveredController.abort()
  })
})
