jest.mock('../../lib/sweepers', () => ({
  sweepAbandonedCarts: jest.fn(async () => ({ transitioned: 0 })),
  sweepExpiredCarts: jest.fn(async () => ({ transitioned: 0 })),
  sweepExpiredProposals: jest.fn(async () => ({ transitioned: 0 })),
}))

import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { sweepAbandonedCarts, sweepExpiredCarts } from '../../lib/sweepers'
import handleMarkAbandoned from '../mark-abandoned.worker'
import handleExpire from '../expire.worker'
import type { CartSweepTickPayload } from '../mark-abandoned.worker'

const sweepAbandonedMock = sweepAbandonedCarts as jest.MockedFunction<typeof sweepAbandonedCarts>
const sweepExpiredMock = sweepExpiredCarts as jest.MockedFunction<typeof sweepExpiredCarts>

const TENANT = 'tenant-sweep-worker-1'

type WorkerHandler = typeof handleMarkAbandoned

function makeJob(payload: CartSweepTickPayload): QueuedJob<CartSweepTickPayload> {
  return { id: 'job-1', payload, createdAt: new Date().toISOString() } as QueuedJob<CartSweepTickPayload>
}

function makeContext(tokens: Record<string, unknown>) {
  const forked = { forked: true }
  const em = { fork: jest.fn(() => forked) }
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    if (name in tokens) return tokens[name]
    throw new Error(`[internal] unexpected token ${name}`)
  })
  return { ctx: { resolve } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }, forked, resolve }
}

const workers: Array<[string, WorkerHandler, jest.MockedFunction<typeof sweepAbandonedCarts>]> = [
  ['cart:mark-abandoned', handleMarkAbandoned, sweepAbandonedMock],
  ['cart:expire', handleExpire, sweepExpiredMock],
]

beforeEach(() => {
  sweepAbandonedMock.mockClear()
  sweepExpiredMock.mockClear()
})

describe.each(workers)('%s worker', (_label, handle, sweep) => {
  it('passes promotionCodeService to the sweep in its options', async () => {
    const codeService = { releaseCode: jest.fn() }
    const { ctx, forked } = makeContext({ promotionCodeService: codeService })

    await handle(makeJob({ tenantId: TENANT }), ctx)

    expect(sweep).toHaveBeenCalledTimes(1)
    const [emArg, scopeArg, nowArg, optionsArg] = sweep.mock.calls[0]
    expect(emArg).toBe(forked)
    expect(scopeArg).toEqual({ tenantId: TENANT })
    expect(nowArg).toBeInstanceOf(Date)
    expect(optionsArg).toEqual(expect.objectContaining({ codeService }))
  })

  it('fails the tick before any cart transitions when promotionCodeService cannot be resolved', async () => {
    const { ctx } = makeContext({})

    await expect(handle(makeJob({ tenantId: TENANT }), ctx)).rejects.toThrow('unexpected token promotionCodeService')

    expect(sweep).not.toHaveBeenCalled()
  })

  it('skips a tick without a tenant and resolves nothing', async () => {
    const { ctx, resolve } = makeContext({})

    await handle(makeJob({}), ctx)

    expect(resolve).not.toHaveBeenCalled()
    expect(sweep).not.toHaveBeenCalled()
  })
})
