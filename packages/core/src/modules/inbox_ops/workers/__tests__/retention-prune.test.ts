import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import type { RetentionPrunePayload } from '@open-mercato/shared/lib/retention/prune'
import * as retention from '../../lib/retention'
import handle, { handleInboxOpsRetentionPruneJob, metadata } from '../retention-prune'

const mockReport = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReport(...args),
}))

function job(payload: RetentionPrunePayload): QueuedJob<RetentionPrunePayload> {
  return { id: 'retention-job', payload, createdAt: new Date(0).toISOString() }
}

type HandlerContext = JobContext & { resolve: <T = unknown>(name: string) => T }

function context(resolve: HandlerContext['resolve']): HandlerContext {
  return { jobId: 'retention-job', queueName: metadata.queue, attemptNumber: 1, resolve }
}

describe('InboxOps retention worker linkage', () => {
  afterEach(() => jest.restoreAllMocks())

  it('registers the accepted schedule against the real worker queue without changing enabled state', async () => {
    const register = jest.fn()
    const result = await retention.registerInboxOpsRetentionSchedule({
      hasRegistration: () => true,
      resolve: (() => ({ register })) as never,
    })
    expect(result.registered).toBe(true)
    expect(metadata).toEqual({ queue: 'retention-prune', id: 'inbox_ops:retention-prune', concurrency: 1 })
    expect(register).toHaveBeenCalledWith({
      id: stableScheduleUuid('inbox_ops:retention-prune'),
      name: 'Inbox ops email payload retention prune',
      description: expect.stringContaining('without open proposals'),
      scopeType: 'system', scheduleType: 'cron', scheduleValue: '0 3 * * *', timezone: 'UTC',
      targetType: 'queue', targetQueue: metadata.queue, targetPayload: { module: 'inbox_ops' },
      sourceType: 'module', sourceModule: 'inbox_ops',
    })
    expect(register.mock.calls[0][0]).not.toHaveProperty('isEnabled')
  })

  it.each([{ module: 'other' }, {}, { module: ' ' }])(
    'does not resolve data or queues for a foreign or malformed payload %j', async (payload) => {
      const resolve = jest.fn()
      expect(await handleInboxOpsRetentionPruneJob(job(payload as RetentionPrunePayload), context(resolve))).toBeNull()
      await handle(job(payload as RetentionPrunePayload), context(resolve))
      expect(resolve).not.toHaveBeenCalled()
    },
  )

  it('uses the real bounded runner and honors the disabled window without data access or queue allocation', async () => {
    const forked = { transactional: jest.fn(), getConnection: jest.fn() }
    const fork = jest.fn(() => forked)
    const resolve = jest.fn(() => ({ fork }))
    const enqueue = jest.fn()
    const result = await handleInboxOpsRetentionPruneJob(job({ module: 'inbox_ops' }), context(resolve as never), {
      env: { OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS: '0' },
      continuationQueue: { enqueue }, logReport: false,
    })
    expect(resolve).toHaveBeenCalledWith('em')
    expect(fork).toHaveBeenCalledTimes(1)
    expect(result?.results).toEqual([expect.objectContaining({
      table: 'inbox_emails', action: 'clear', disabled: true, affected: 0, batches: 0,
    })])
    expect(forked.transactional).not.toHaveBeenCalled()
    expect(forked.getConnection).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('reports an actual scoped handler resolution failure without fabricating a production export', async () => {
    const error = new Error('[internal] Missing entity manager')
    await handle(job({ module: 'inbox_ops' }), context(() => { throw error }))
    expect(mockReport).toHaveBeenCalledWith(error, { module: 'inbox_ops', code: 'inbox_ops.retention_prune_failed' })
  })
})
