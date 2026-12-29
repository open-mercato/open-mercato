/** @jest-environment node */
const emitEvent = jest.fn(async () => undefined)
const getAuthFromRequest = jest.fn()
const runRouteMutationGuards = jest.fn(async () => ({
  ok: true,
  runAfterSuccess: async () => undefined,
}))
const recordIndexerLog = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'eventBus') return { emitEvent }
      if (name === 'em') return null
      throw new Error(`unexpected resolve: ${name}`)
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: (...args: unknown[]) => recordIndexerLog(...args),
}))

import { POST } from '../reindex'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

describe('POST /api/query_index/reindex persistent emit scope', () => {
  beforeEach(() => {
    emitEvent.mockClear()
    getAuthFromRequest.mockReset().mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
  })

  it('passes trusted tenantId and organizationId in emit options for query_index.vectorize_purge', async () => {
    const req = new Request('http://localhost/api/query_index/reindex', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entityType: 'customers:customer_entity',
        force: true,
        partitionCount: 2,
      }),
    })

    const res = await POST(req)
    expect(res.status).toBe(200)

    const purgeCall = emitEvent.mock.calls.find(([eventId]) => eventId === 'query_index.vectorize_purge')
    expect(purgeCall).toBeDefined()
    expect(purgeCall?.[1]).toEqual({
      entityType: 'customers:customer_entity',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(purgeCall?.[2]).toEqual({
      persistent: true,
      deliverInline: false,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })
})
