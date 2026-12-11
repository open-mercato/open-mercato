import { POST } from '../api/pricing/sync/route'

const enqueueMock = jest.fn(async () => 'job-1')
const getQueueMock = jest.fn((_name: string) => ({ enqueue: enqueueMock }))
const syncMock = jest.fn()

jest.mock('../lib/queue', () => ({
  AGENT_ORCHESTRATOR_PRICING_SYNC_QUEUE: 'agent-orchestrator-pricing-sync',
  getAgentOrchestratorQueue: (name: string) => getQueueMock(name),
}))

jest.mock('../lib/pricing/syncService', () => ({
  ...jest.requireActual('../lib/pricing/syncService'),
  syncPriceCatalog: (...args: unknown[]) => syncMock(...args),
}))

const auth = { sub: 'user', tenantId: 'tenant', orgId: 'org' }
const request = () => new Request('http://localhost/api/agent_orchestrator/pricing/sync', { method: 'POST' })

describe('POST /api/agent_orchestrator/pricing/sync', () => {
  const previous = process.env.OM_AGENT_PRICING_SYNC

  beforeEach(() => {
    enqueueMock.mockClear()
    getQueueMock.mockClear()
    syncMock.mockClear()
    delete process.env.OM_AGENT_PRICING_SYNC
  })

  afterAll(() => {
    if (previous === undefined) delete process.env.OM_AGENT_PRICING_SYNC
    else process.env.OM_AGENT_PRICING_SYNC = previous
  })

  it('enqueues one coalesced sync job instead of syncing inline', async () => {
    const response = await POST(request(), { params: {}, auth })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ queued: true, skipped: false })
    expect(getQueueMock).toHaveBeenCalledWith('agent-orchestrator-pricing-sync')
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock).toHaveBeenCalledWith({}, expect.objectContaining({ coalesce: { key: 'pricing-sync:global' } }))
    expect(syncMock).not.toHaveBeenCalled()
  })

  it('reports skipped without enqueueing when the sync is switched off', async () => {
    process.env.OM_AGENT_PRICING_SYNC = 'off'
    const response = await POST(request(), { params: {}, auth })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ queued: false, skipped: true })
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 401 without an auth context', async () => {
    const response = await POST(request(), { params: {}, auth: null })
    expect(response.status).toBe(401)
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})
