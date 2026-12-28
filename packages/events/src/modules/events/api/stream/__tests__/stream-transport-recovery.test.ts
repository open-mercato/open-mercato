const mockResolveOrganizationScopeForRequest = jest.fn(async ({ auth }: { auth: { tenantId: string; orgId: string } }) => ({
  selectedId: auth.orgId,
  filterIds: [auth.orgId],
  allowedIds: [auth.orgId],
  tenantId: auth.tenantId,
}))

const mockResolveRequestContext = jest.fn(async () => ({
  ctx: {
    auth: {
      tenantId: 't1',
      sub: 'u1',
      orgId: 'o1',
      roles: ['admin'],
    },
    container: {
      resolve(name: string) {
        if (name !== 'organizationScopeService') throw new Error(`Unexpected service: ${name}`)
        return { resolveForRequest: mockResolveOrganizationScopeForRequest }
      },
    },
  },
}))

jest.mock('@open-mercato/shared/lib/api/context', () => ({
  resolveRequestContext: (...args: unknown[]) => mockResolveRequestContext(...args),
}))

import {
  EVENT_TRANSPORT_CONTRACT_VERSION,
  defineEventTransportRegistration,
  initializeEventTransports,
  resetEventTransportRuntimeForTests,
  type EventTransportState,
} from '../../../../../transport'
import { GET } from '../route'

describe('Staff SSE stream — browser event transport 503 and disconnect recovery', () => {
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

  it('closes active streams on transport unavailability, returns 503 while down, and resumes 200 on recovery', async () => {
    process.env.OM_BROWSER_EVENT_TRANSPORT = 'test/staff-sse-transport'
    let state: EventTransportState = 'ready'
    let notifyState: ((next: EventTransportState, reason?: string) => void) | null = null

    await initializeEventTransports([
      defineEventTransportRegistration({
        packageMetadata: {
          name: '@test/staff-sse-transport',
          version: '1.0.0',
          openMercato: {
            eventTransport: {
              contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
              id: 'test/staff-sse-transport',
              edition: 'oss',
            },
          },
        },
        load: async () => ({
          id: 'test/staff-sse-transport',
          packageName: '@test/staff-sse-transport',
          contractVersion: EVENT_TRANSPORT_CONTRACT_VERSION,
          packageVersion: '1.0.0',
          edition: 'oss',
          createTransport: () => ({
            id: 'test/staff-sse-transport',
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
    const openResponse = await GET(new Request('http://localhost/api/events/stream', { signal: openController.signal }))
    expect(openResponse.status).toBe(200)
    const reader = openResponse.body!.getReader()
    const connectedChunk = await reader.read()
    expect(new TextDecoder().decode(connectedChunk.value)).toBe(': connected\n\n')

    // Transport disconnects -> active SSE stream closes and new requests receive 503
    state = 'unavailable'
    notifyState?.('unavailable', 'broker_disconnected')

    const closedRead = await reader.read()
    expect(closedRead.done).toBe(true)

    const unavailableResponse = await GET(new Request('http://localhost/api/events/stream'))
    expect(unavailableResponse.status).toBe(503)

    // Transport recovers -> new SSE requests succeed with 200 again
    state = 'ready'
    notifyState?.('ready')

    const recoveredController = new AbortController()
    const recoveredResponse = await GET(
      new Request('http://localhost/api/events/stream', { signal: recoveredController.signal }),
    )
    expect(recoveredResponse.status).toBe(200)
    recoveredController.abort()
  })
})
