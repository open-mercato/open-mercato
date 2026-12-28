const mockExpirePendingApprovals = jest.fn(async (..._args: unknown[]) => ({ expiredCount: 0, emitFailures: 0 }))
const mockReportError = jest.fn()

jest.mock('../../lib/expireApprovals', () => ({
  expirePendingApprovals: (...args: unknown[]) => mockExpirePendingApprovals(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import type { QueuedJob } from '@open-mercato/queue'
import handle, { metadata, type ExpireApprovalsTickPayload } from '../expire-approvals.worker'
import { CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from '../../lib/queues'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'

function job(payload: ExpireApprovalsTickPayload): QueuedJob<ExpireApprovalsTickPayload> {
  return { id: 'job-1', payload, createdAt: new Date().toISOString() } as QueuedJob<ExpireApprovalsTickPayload>
}

function context(registrations: Record<string, unknown>) {
  const forked = { forked: true }
  const em = { fork: jest.fn(() => forked) }
  const resolve = jest.fn((name: string, options?: { allowUnregistered?: boolean }) => {
    if (name === 'em') return em
    if (name in registrations) return registrations[name]
    if (options?.allowUnregistered) return undefined
    throw new Error(`not registered: ${name}`)
  })
  return { ctx: { jobId: 'job-1', attemptNumber: 1, queueName: metadata.queue, resolve } as never, forked }
}

beforeEach(() => {
  mockExpirePendingApprovals.mockClear()
  mockReportError.mockClear()
})

describe('expire-approvals worker', () => {
  it('declares the expire-approvals queue with concurrency 1', () => {
    expect(metadata).toEqual({ queue: CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE, id: 'customer_groups:expire-approvals', concurrency: 1 })
  })

  it('runs the sweep for the tenant of the schedule payload on a forked em with the soft RBAC peer', async () => {
    const rbac = { userHasAllFeatures: jest.fn() }
    const { ctx, forked } = context({ customerRbacService: rbac })

    await handle(job({ scope: { tenantId: TENANT_ID } }), ctx)

    expect(mockExpirePendingApprovals).toHaveBeenCalledWith({ em: forked, rbac, tenantId: TENANT_ID })
  })

  it('accepts a top-level tenantId and runs without customer_accounts', async () => {
    const { ctx, forked } = context({})

    await handle(job({ tenantId: TENANT_ID }), ctx)

    expect(mockExpirePendingApprovals).toHaveBeenCalledWith({ em: forked, rbac: null, tenantId: TENANT_ID })
  })

  it('skips a payload without a tenant', async () => {
    const { ctx } = context({})
    await handle(job({}), ctx)
    expect(mockExpirePendingApprovals).not.toHaveBeenCalled()
  })

  it('reports and rethrows a failed sweep so the queue retries it', async () => {
    const { ctx } = context({})
    mockExpirePendingApprovals.mockRejectedValueOnce(new Error('db down'))

    await expect(handle(job({ tenantId: TENANT_ID }), ctx)).rejects.toThrow('db down')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.expire_approvals.failed' }))
  })
})
