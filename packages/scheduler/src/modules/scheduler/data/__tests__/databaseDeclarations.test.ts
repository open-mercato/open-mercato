import { database } from '../../database'
import { ScheduledJob, ScheduledJobOccurrence, SchedulerTriggerHeartbeat } from '../entities'
import { ScheduledJobSubscriber } from '../../lib/scheduledJobSubscriber'

describe('scheduler database declarations & triggerRevision', () => {
  it('declares schedule, execution, occurrence, and heartbeat tables with required classifications', () => {
    const byTable = new Map(database.tables.map((t) => [t.table, t]))
    expect(byTable.get('scheduled_jobs')).toMatchObject({
      classification: 'mixed',
      tenantNullable: true,
    })
    expect(byTable.get('scheduled_job_occurrences')).toMatchObject({
      classification: 'mixed',
      tenantNullable: true,
    })
    expect(byTable.get('scheduled_job_executions')).toMatchObject({ classification: 'mixed', tenantNullable: true })
    expect(byTable.get('scheduler_trigger_heartbeats')).toMatchObject({
      classification: 'global',
    })
  })

  it('defaults ScheduledJob.triggerRevision to 1 and exposes occurrence/heartbeat entities', () => {
    const job = new ScheduledJob()
    expect(job.triggerRevision).toBe(1)

    const occ = new ScheduledJobOccurrence()
    expect(occ.deliveryState).toBe('pending')
    expect(occ.executionState).toBe('pending')
    expect(occ.attemptCount).toBe(0)

    const hb = new SchedulerTriggerHeartbeat()
    expect(hb.pendingCount).toBe(0)
    expect(hb.attentionRequiredCount).toBe(0)
  })

  it('ignores triggerRevision-only and runtime timestamp updates in ScheduledJobSubscriber', async () => {
    const previous = process.env.QUEUE_STRATEGY
    process.env.QUEUE_STRATEGY = 'async'
    try {
      const register = jest.fn()
      const unregister = jest.fn()
      const subscriber = new ScheduledJobSubscriber()
      subscriber.setContainer({
        hasRegistration: (key: string) => key === 'bullmqSchedulerService',
        resolve: () => ({ register, unregister }),
      } as never)

      const job = Object.assign(new ScheduledJob(), {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Heartbeat check',
        isEnabled: true,
        deletedAt: null,
        triggerRevision: 2,
      })

      await subscriber.afterFlush({
        em: { isInTransaction: () => false },
        uow: {
          getChangeSets: () => [{
            type: 'update',
            entity: job,
            meta: { className: 'ScheduledJob' },
            payload: { triggerRevision: 2, nextRunAt: new Date(), lastRunAt: new Date() },
          }],
        },
      } as never)

      expect(register).not.toHaveBeenCalled()
      expect(unregister).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.QUEUE_STRATEGY
      else process.env.QUEUE_STRATEGY = previous
    }
  })
})
