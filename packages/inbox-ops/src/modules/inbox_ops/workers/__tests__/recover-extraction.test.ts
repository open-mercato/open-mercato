import registerRecovery from '../../upgrades/0.11.0-register-extraction-recovery'
import { registerExtractionRecovery } from '../../lib/extractionRecoverySchedule'
import handle, { metadata } from '../recover-extraction'
import { InboxEmail, InboxProposal } from '../../data/entities'

const mockFind = jest.fn()
const mockFindOne = jest.fn()
const mockEmit = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: (...args: unknown[]) => mockEmit(...args),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const transaction = {}
const em = {
  fork: jest.fn(),
  transactional: jest.fn(async (run) => run(transaction)),
}

describe('extraction recovery', () => {
  it('uses the setup schedule ID on upgrade and defers queue sync until commit', async () => {
    const register = jest.fn()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: jest.fn(() => ({ register })),
    }
    const installed = await registerExtractionRecovery(container)
    const deferAfterCommit = jest.fn()
    await registerRecovery.run({ container, em, deferAfterCommit, ...scope } as never)
    expect(register).toHaveBeenLastCalledWith(expect.objectContaining({
      id: installed.scheduleId, targetQueue: metadata.queue, scheduleValue: '*/5 * * * *', scopeType: 'system',
    }), { em, afterCommit: deferAfterCommit })
    expect(register.mock.calls[1][0]).not.toHaveProperty('isEnabled')
  })

  it('rechecks scoped leases and reconciles existing proposals before dispatching', async () => {
    em.fork.mockReturnValue(em)
    const jobs = ['delivered', 'deleted', 'queued', 'abandoned'].map((id) => ({ id, ...scope }))
    const rows = jobs.map((job, i) => ({
      ...job,
      updatedAt: new Date(0),
      status: i === 2 ? 'received' : 'processing',
      metadata: { extractionOwner: 'expired', source: 'text_extract' },
    }))
    mockFind.mockResolvedValueOnce(jobs).mockResolvedValueOnce([])
    mockFindOne.mockResolvedValueOnce(rows[0]).mockResolvedValueOnce({ id: 'existing' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(rows[2]).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(rows[3]).mockResolvedValueOnce(null)
    mockEmit.mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValueOnce(undefined)

    await handle({ id: 'job', payload: {}, createdAt: new Date().toISOString() }, {
      jobId: 'job', queueName: metadata.queue, attemptNumber: 1, resolve: jest.fn(() => em),
    })

    expect(mockFind).toHaveBeenCalledWith(em, InboxEmail, expect.objectContaining({
      deletedAt: null,
      $and: [
        {
          $or: [
            { attachmentsStatus: null },
            { attachmentsStatus: 'completed' },
          ],
        },
        {
          $or: [
            { status: 'received', updatedAt: { $lt: expect.any(Date) } },
            { status: 'processing', updatedAt: { $lt: expect.any(Date) } },
          ],
        },
      ],
    }), expect.objectContaining({ limit: 100 }))
    expect(mockFindOne).toHaveBeenCalledWith(transaction, InboxProposal,
      { ...scope, isActive: true, deletedAt: null, inboxEmailId: 'delivered' }, expect.anything(), scope)
    expect(rows[0].status).toBe('needs_review')
    expect(rows[2].status).toBe('received')
    expect(rows[3].status).toBe('received')
    expect(rows[3].metadata).toEqual({ source: 'text_extract', extractionRetries: 1 })
    expect(mockEmit.mock.calls.map(([, event]) => event.emailId)).toEqual(['queued', 'abandoned'])
  })
})
