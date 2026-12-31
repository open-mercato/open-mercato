jest.mock('../../lib/sweepers', () => ({
  sweepExpiredCarts: jest.fn(async () => ({ transitioned: 0 })),
  sweepExpiredProposals: jest.fn(async () => ({ transitioned: 0 })),
}))

import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { sweepExpiredCarts, sweepExpiredProposals } from '../../lib/sweepers'
import handleExpire from '../expire.worker'
import type { CartSweepTickPayload } from '../expire.worker'

const sweepCartsMock = sweepExpiredCarts as jest.MockedFunction<typeof sweepExpiredCarts>
const sweepProposalsMock = sweepExpiredProposals as jest.MockedFunction<typeof sweepExpiredProposals>

const TENANT = 'tenant-expire-worker-1'

function makeJob(payload: CartSweepTickPayload): QueuedJob<CartSweepTickPayload> {
  return { id: 'job-1', payload, createdAt: new Date().toISOString() } as QueuedJob<CartSweepTickPayload>
}

function makeContext() {
  const forks: unknown[] = []
  const em = {
    fork: jest.fn(() => {
      const forked = { fork: forks.length }
      forks.push(forked)
      return forked
    }),
  }
  const codeService = { releaseCode: jest.fn() }
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'promotionCodeService') return codeService
    throw new Error(`[internal] unexpected token ${name}`)
  })
  return { ctx: { resolve } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }, forks, codeService }
}

beforeEach(() => {
  sweepCartsMock.mockReset().mockResolvedValue({ transitioned: 0 })
  sweepProposalsMock.mockReset().mockResolvedValue({ transitioned: 0 })
})

describe('cart:expire worker', () => {
  it('runs the basket and the proposal sweep, each on its own fork, with the same tick time and code service', async () => {
    const { ctx, forks, codeService } = makeContext()

    await handleExpire(makeJob({ tenantId: TENANT }), ctx)

    expect(forks).toHaveLength(2)
    const [cartsEm, cartsScope, cartsNow, cartsOptions] = sweepCartsMock.mock.calls[0]
    const [proposalsEm, proposalsScope, proposalsNow, proposalsOptions] = sweepProposalsMock.mock.calls[0]
    expect(cartsEm).toBe(forks[0])
    expect(proposalsEm).toBe(forks[1])
    expect(cartsScope).toEqual({ tenantId: TENANT })
    expect(proposalsScope).toEqual({ tenantId: TENANT })
    expect(proposalsNow).toBe(cartsNow)
    expect(cartsOptions).toEqual({ codeService, approvalService: null })
    expect(proposalsOptions).toEqual({ codeService, approvalService: null })
  })

  it('still runs the proposal sweep when the basket sweep throws, then rethrows the basket error', async () => {
    const basketError = new Error('basket sweep failed')
    sweepCartsMock.mockRejectedValueOnce(basketError)
    const { ctx } = makeContext()

    await expect(handleExpire(makeJob({ tenantId: TENANT }), ctx)).rejects.toBe(basketError)

    expect(sweepProposalsMock).toHaveBeenCalledTimes(1)
  })

  it('rethrows the proposal sweep error after the basket sweep completed', async () => {
    const proposalError = new Error('proposal sweep failed')
    sweepProposalsMock.mockRejectedValueOnce(proposalError)
    const { ctx } = makeContext()

    await expect(handleExpire(makeJob({ tenantId: TENANT }), ctx)).rejects.toBe(proposalError)

    expect(sweepCartsMock).toHaveBeenCalledTimes(1)
  })

  it('rethrows the first error when both sweeps fail', async () => {
    const basketError = new Error('basket sweep failed')
    sweepCartsMock.mockRejectedValueOnce(basketError)
    sweepProposalsMock.mockRejectedValueOnce(new Error('proposal sweep failed'))
    const { ctx } = makeContext()

    await expect(handleExpire(makeJob({ tenantId: TENANT }), ctx)).rejects.toBe(basketError)
    expect(sweepProposalsMock).toHaveBeenCalledTimes(1)
  })
})
