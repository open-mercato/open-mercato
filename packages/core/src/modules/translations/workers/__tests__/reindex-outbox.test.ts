import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { reconcileTranslationReindexOutbox } from '../../lib/reindex-outbox'
import handle, { metadata, type ReindexOutboxTickPayload } from '../reindex-outbox'

jest.mock('../../lib/reindex-outbox', () => ({
  TRANSLATIONS_REINDEX_OUTBOX_QUEUE: 'translations-reindex-outbox',
  reconcileTranslationReindexOutbox: jest.fn(async () => ({ processed: 0, succeeded: 0, failed: 0 })),
}))

const mockReconcile = jest.mocked(reconcileTranslationReindexOutbox)

function createContext() {
  const forkedEm = { marker: 'forked' } as unknown as EntityManager
  const baseEm = { fork: jest.fn(() => forkedEm) } as unknown as EntityManager
  const ctx = {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: metadata.queue,
    resolve: jest.fn((name: string) => {
      if (name === 'em') return baseEm
      throw new Error(`unexpected resolve: ${name}`)
    }),
  } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }
  return { ctx, baseEm, forkedEm }
}

describe('translations reindex-outbox worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('reconciles the tenant specified in scope.tenantId using a forked EntityManager', async () => {
    const { ctx, baseEm, forkedEm } = createContext()
    mockReconcile.mockResolvedValueOnce({ processed: 2, succeeded: 2, failed: 0 })

    await handle(
      { id: 'job-1', payload: { scope: { tenantId: 'tenant-1' } } } as QueuedJob<ReindexOutboxTickPayload>,
      ctx,
    )

    expect(baseEm.fork).toHaveBeenCalledTimes(1)
    expect(mockReconcile).toHaveBeenCalledWith(forkedEm, { tenantId: 'tenant-1' })
  })

  it('falls back to top-level tenantId when scope.tenantId is omitted', async () => {
    const { ctx, forkedEm } = createContext()

    await handle(
      { id: 'job-2', payload: { tenantId: 'tenant-2' } } as QueuedJob<ReindexOutboxTickPayload>,
      ctx,
    )

    expect(mockReconcile).toHaveBeenCalledWith(forkedEm, { tenantId: 'tenant-2' })
  })

  it.each([
    ['empty payload', {}],
    ['null scope.tenantId', { scope: { tenantId: null } }],
    ['blank tenantId', { tenantId: '   ' }],
  ])('fails closed and skips sweeping when job has %s', async (_label, payload) => {
    const { ctx } = createContext()

    await handle(
      { id: 'job-3', payload } as QueuedJob<ReindexOutboxTickPayload>,
      ctx,
    )

    expect(ctx.resolve).not.toHaveBeenCalled()
    expect(mockReconcile).not.toHaveBeenCalled()
  })
})
