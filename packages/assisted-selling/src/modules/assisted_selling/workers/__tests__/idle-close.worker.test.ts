const mockSweep = jest.fn()
const mockReport = jest.fn()

jest.mock('../../lib/sweepers', () => ({ sweepIdleThreads: (...args: unknown[]) => mockSweep(...args) }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: (...args: unknown[]) => mockReport(...args) }))

import type { JobContext, QueuedJob } from '@open-mercato/queue'
import handle, { metadata, type AssistedSellingIdleCloseTickPayload } from '../idle-close.worker'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

function run(payload: AssistedSellingIdleCloseTickPayload) {
  const forked = { forked: true }
  const em = { fork: jest.fn(() => forked) }
  const ctx = { jobId: 'job-1', attemptNumber: 1, queueName: metadata.queue, resolve: (name: string) => (name === 'em' ? em : undefined) }
  const job = { id: 'job-1', payload, createdAt: new Date().toISOString() } as QueuedJob<AssistedSellingIdleCloseTickPayload>
  return { promise: handle(job, ctx as unknown as JobContext & { resolve: <T>(name: string) => T }), em, forked }
}

beforeEach(() => {
  mockSweep.mockReset()
  mockReport.mockReset()
})

describe('assisted_selling:idle-close worker', () => {
  it('keeps the frozen queue and worker ids with concurrency 1', () => {
    expect(metadata).toEqual({ queue: 'assisted_selling.idle_close', id: 'assisted_selling:idle-close', concurrency: 1 })
  })

  it('sweeps the payload scope with a forked em', async () => {
    mockSweep.mockResolvedValue({ closedCount: 2 })
    const { promise, em, forked } = run({ scope })
    await promise
    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(mockSweep).toHaveBeenCalledWith(forked, scope)
  })

  it('skips a tick without a full scope', async () => {
    await run({ scope: { tenantId: scope.tenantId } }).promise
    await run({}).promise
    expect(mockSweep).not.toHaveBeenCalled()
  })

  it('reports and rethrows a failing sweep', async () => {
    const failure = new Error('db down')
    mockSweep.mockRejectedValue(failure)
    await expect(run({ scope }).promise).rejects.toBe(failure)
    expect(mockReport).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.idle_close_failed' })
  })
})
