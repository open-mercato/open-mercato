jest.mock('../../lib/sweepers', () => ({
  sweepAbandonedCarts: jest.fn(async () => ({ transitioned: 0 })),
  sweepExpiredCarts: jest.fn(async () => ({ transitioned: 0 })),
  sweepExpiredProposals: jest.fn(async () => ({ transitioned: 0 })),
  purgeExpiredCarts: jest.fn(async () => ({ transitioned: 0 })),
}))

import { asValue, createContainer, InjectionMode } from 'awilix'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { purgeExpiredCarts, sweepAbandonedCarts, sweepExpiredCarts, sweepExpiredProposals } from '../../lib/sweepers'
import handleMarkAbandoned from '../mark-abandoned.worker'
import handleExpire from '../expire.worker'
import handlePurge from '../purge-expired.worker'

const TENANT = 'tenant-approval-sweep-1'
const codeService = { releaseCode: jest.fn() }
const approvalService = { getApproval: jest.fn(), requestApproval: jest.fn(), withdrawApproval: jest.fn() }

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

function makeJob() {
  return { id: 'job-1', payload: { tenantId: TENANT }, createdAt: new Date().toISOString() } as QueuedJob<{ tenantId: string }>
}

function makeContext(extra: Record<string, unknown> = {}): HandlerContext {
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  const em = { fork: () => ({ forked: true }) }
  container.register({ em: asValue(em), promotionCodeService: asValue(codeService) })
  for (const [name, value] of Object.entries(extra)) container.register({ [name]: asValue(value) })
  return { resolve: (name: string, options?: { allowUnregistered?: boolean }) => container.resolve(name, options) } as unknown as HandlerContext
}

function optionsOf(mock: unknown) {
  const calls = (mock as jest.Mock).mock.calls
  return calls[calls.length - 1][3]
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('cart:mark-abandoned approval expiry (§9a.5)', () => {
  it('reads approval_expiry_days from moduleConfigService for the tenant', async () => {
    const moduleConfigService = { getValue: jest.fn(async () => '30') }
    await handleMarkAbandoned(makeJob(), makeContext({ moduleConfigService }))
    expect(moduleConfigService.getValue).toHaveBeenCalledWith('customer_groups', 'approval_expiry_days', {
      defaultValue: 14,
      scope: { tenantId: TENANT },
    })
    expect(optionsOf(sweepAbandonedCarts)).toEqual({ codeService, approvalExpiryDays: 30 })
  })

  it('falls back to 14 without moduleConfigService, for an unusable value, or when the read fails', async () => {
    await handleMarkAbandoned(makeJob(), makeContext())
    expect(optionsOf(sweepAbandonedCarts)).toEqual({ codeService, approvalExpiryDays: 14 })

    await handleMarkAbandoned(makeJob(), makeContext({ moduleConfigService: { getValue: async () => -1 } }))
    expect(optionsOf(sweepAbandonedCarts)).toEqual({ codeService, approvalExpiryDays: 14 })

    await handleMarkAbandoned(makeJob(), makeContext({ moduleConfigService: { getValue: async () => Promise.reject(new Error('down')) } }))
    expect(optionsOf(sweepAbandonedCarts)).toEqual({ codeService, approvalExpiryDays: 14 })
  })
})

describe('cart:expire and cart:purge-expired approval service (§9a.4)', () => {
  it('pass the request-root approval service when customer_groups is registered', async () => {
    const ctx = makeContext({ customerPurchaseApprovalService: approvalService })
    await handleExpire(makeJob(), ctx)
    await handlePurge(makeJob(), ctx)
    expect(optionsOf(sweepExpiredCarts)).toEqual({ codeService, approvalService })
    expect(optionsOf(sweepExpiredProposals)).toEqual({ codeService, approvalService })
    expect(optionsOf(purgeExpiredCarts)).toEqual({ approvalService })
  })

  it('pass null without it', async () => {
    const ctx = makeContext()
    await handleExpire(makeJob(), ctx)
    await handlePurge(makeJob(), ctx)
    expect(optionsOf(sweepExpiredCarts)).toEqual({ codeService, approvalService: null })
    expect(optionsOf(purgeExpiredCarts)).toEqual({ approvalService: null })
  })
})
