import {
  buildOccurrenceQueueJobId,
  pruneOperationalStateInEm,
  publishPendingOccurrencesInEm,
  readPostgresDeploymentHealthFromEm,
  reconcileStaleClaimsInEm,
  recordHeartbeatInEm,
  reserveDueOccurrencesInEm,
} from '../postgresTriggerStore'

jest.mock('../../events', () => ({
  emitSchedulerEvent: jest.fn(async () => undefined),
}))

describe('postgresTriggerStore', () => {
  it.each([
    ['late poll', '11:59:00', '12:14:00'],
    ['multi-interval downtime', '11:01:00', '12:01:00'],
    ['exact boundary', '11:45:00', '12:15:00'],
    ['exact due instant', '12:00:00', '12:15:00'],
  ])('advances interval cadence without touching updated_at on %s', async (_scenario, scheduledTime, nextTime) => {
    const transaction = { testTransaction: true }
    const execute = jest.fn(async (sql: string, _params?: unknown[], _method?: string, context?: unknown) => {
      expect(context).toBe(transaction)
      if (sql.includes('select now() as db_now')) {
        return [{ db_now: new Date('2026-12-11T12:00:00.000Z') }]
      }
      if (sql.includes('from scheduled_jobs')) {
        return [{
          id: '11111111-1111-4111-8111-111111111111',
          scope_type: 'tenant',
          tenant_id: '22222222-2222-4222-8222-222222222222',
          organization_id: null,
          schedule_type: 'interval',
          schedule_value: '15m',
          timezone: 'UTC',
          trigger_revision: 3,
          next_run_at: new Date(`2026-12-11T${scheduledTime}.000Z`),
        }]
      }
      if (sql.includes('insert into scheduled_job_occurrences')) {
        return [{ id: 'occ-1' }]
      }
      return []
    })

    const em = {
      transactional: async <T>(fn: (txEm: unknown) => Promise<T>) => fn({
        getConnection: () => ({ execute }),
        getTransactionContext: () => transaction,
      }),
    }

    const res = await reserveDueOccurrencesInEm(em as never, {
      batchSize: 10,
      leaseOwner: 'ctrl-1',
    })

    expect(res).toEqual({ reservedCount: 1, skippedCount: 0 })
    const selectDue = execute.mock.calls.find(([sql]) => String(sql).includes('for update skip locked'))
    expect(selectDue).toBeDefined()
    const updateNext = execute.mock.calls.find(([sql]) => String(sql).startsWith('update scheduled_jobs set next_run_at = ?'))
    expect(updateNext).toBeDefined()
    expect(String(updateNext![0])).not.toContain('updated_at')
    expect(updateNext?.[1]?.[0]).toEqual(new Date(`2026-12-11T${nextTime}.000Z`))
  })

  it('claims pending occurrences in short tx, publishes after commit with deterministic jobId, and skips superseded revisions', async () => {
    let insideTx = false
    const transaction = { testTransaction: true }
    const publisher = jest.fn(async () => {
      expect(insideTx).toBe(false)
      return 'occ-valid-1'
    })

    const execute = jest.fn(async (sql: string, _params?: unknown[], _method?: string, context?: unknown) => {
      expect(context).toBe(insideTx ? transaction : undefined)
      if (sql.includes('select now() as db_now')) return [{ db_now: new Date('2026-12-11T12:00:00.000Z') }]
      if (sql.includes('from scheduled_job_occurrences') && sql.includes('for update skip locked')) {
        return [{ id: 'occ-valid' }, { id: 'occ-stale' }]
      }
      if (sql.includes('left join scheduled_jobs')) {
        return [
          {
            id: 'occ-valid',
            scheduled_job_id: 'sched-1',
            tenant_id: 'tenant-1',
            organization_id: null,
            scope_type: 'tenant',
            trigger_revision: 2,
            scheduled_at: new Date('2026-12-11T12:00:00.000Z'),
            attempt_count: 1,
            live_is_enabled: true,
            live_deleted_at: null,
            live_trigger_revision: 2,
            live_scope_type: 'tenant',
            live_tenant_id: 'tenant-1',
            live_organization_id: null,
          },
          {
            id: 'occ-stale',
            scheduled_job_id: 'sched-2',
            tenant_id: 'tenant-1',
            organization_id: null,
            scope_type: 'tenant',
            trigger_revision: 1,
            scheduled_at: new Date('2026-12-11T12:00:00.000Z'),
            attempt_count: 1,
            live_is_enabled: true,
            live_deleted_at: null,
            live_trigger_revision: 2,
            live_scope_type: 'tenant',
            live_tenant_id: 'tenant-1',
            live_organization_id: null,
          },
        ]
      }
      if (sql.includes('attention_required_count')) {
        return [{ oldest_pending_at: null, pending_count: 0, attention_required_count: 0 }]
      }
      if (sql.includes('returning attempt_count')) return [{ attempt_count: 1 }]
      if (sql.includes("delivery_state = 'accepted'")) return [{ id: 'occ-valid' }]
      return []
    })

    const em = {
      transactional: async <T>(fn: (txEm: unknown) => Promise<T>) => {
        insideTx = true
        try {
          return await fn({ getConnection: () => ({ execute }), getTransactionContext: () => transaction })
        } finally {
          insideTx = false
        }
      },
      getConnection: () => ({ execute }),
      getTransactionContext: () => undefined,
    }

    const res = await publishPendingOccurrencesInEm(em as never, publisher, {
      batchSize: 10,
      leaseOwner: 'ctrl-1',
      leaseMs: 30_000,
      maxAttempts: 5,
    })

    expect(res.publishedCount).toBe(1)
    expect(res.failedCount).toBe(0)
    expect(publisher).toHaveBeenCalledTimes(1)
    expect(publisher).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: 'sched-1',
        occurrenceId: 'occ-valid',
        triggerRevision: 2,
      }),
      { jobId: buildOccurrenceQueueJobId('occ-valid') },
    )
    const supersededUpdate = execute.mock.calls.find(([sql]) => String(sql).includes("delivery_state = 'superseded'"))
    expect(supersededUpdate).toBeDefined()
    const acceptedUpdate = execute.mock.calls.find(([sql]) => String(sql).includes("delivery_state = 'accepted'"))
    expect(acceptedUpdate).toBeDefined()
    expect(String(acceptedUpdate![0])).toContain("and delivery_state in ('pending', 'accepted')")
  })

  it('derives deployment health exclusively from global scheduler_trigger_heartbeats', async () => {
    const now = new Date('2026-12-11T12:00:00.000Z')
    const makeEm = (rows: unknown[]) => ({
      getTransactionContext: () => undefined,
      getConnection: () => ({
        execute: jest.fn(async (sql: string) => {
          expect(sql).toContain('scheduler_trigger_heartbeats')
          expect(sql).not.toContain('scheduled_job_occurrences')
          return rows
        }),
      }),
    })

    // No rows -> unknown
    await expect(readPostgresDeploymentHealthFromEm(makeEm([]) as never, {
      deploymentId: 'default',
      providerId: 'open-mercato/postgres',
      maxHeartbeatAgeMs: 30_000,
      maxPendingAgeMs: 60_000,
      now,
    })).resolves.toEqual({
      state: 'unknown',
      observedAt: null,
      reasonCode: 'no_active_controller',
      attentionRequiredCount: 0,
    })

    // Stale heartbeat -> unknown
    await expect(readPostgresDeploymentHealthFromEm(makeEm([{
      last_seen_at: new Date('2026-12-11T11:58:00.000Z'),
      oldest_pending_at: null,
      pending_count: 0,
      attention_required_count: 0,
      last_error_code: null,
    }]) as never, {
      deploymentId: 'default',
      providerId: 'open-mercato/postgres',
      maxHeartbeatAgeMs: 30_000,
      maxPendingAgeMs: 60_000,
      now,
    })).resolves.toMatchObject({
      state: 'unknown',
      reasonCode: 'heartbeat_stale',
    })

    // Attention required -> degraded
    await expect(readPostgresDeploymentHealthFromEm(makeEm([{
      last_seen_at: new Date('2026-12-11T11:59:55.000Z'),
      oldest_pending_at: null,
      pending_count: 0,
      attention_required_count: 2,
      last_error_code: null,
    }]) as never, {
      deploymentId: 'default',
      providerId: 'open-mercato/postgres',
      maxHeartbeatAgeMs: 30_000,
      maxPendingAgeMs: 60_000,
      now,
    })).resolves.toMatchObject({
      state: 'degraded',
      reasonCode: 'attention_required',
      attentionRequiredCount: 2,
    })

    // Delayed delivery -> degraded
    await expect(readPostgresDeploymentHealthFromEm(makeEm([{
      last_seen_at: new Date('2026-12-11T11:59:55.000Z'),
      oldest_pending_at: new Date('2026-12-11T11:55:00.000Z'),
      pending_count: 4,
      attention_required_count: 0,
      last_error_code: null,
    }]) as never, {
      deploymentId: 'default',
      providerId: 'open-mercato/postgres',
      maxHeartbeatAgeMs: 30_000,
      maxPendingAgeMs: 60_000,
      now,
    })).resolves.toMatchObject({
      state: 'degraded',
      reasonCode: 'delivery_delayed',
    })

    // Fresh clean heartbeat -> healthy
    await expect(readPostgresDeploymentHealthFromEm(makeEm([{
      last_seen_at: new Date('2026-12-11T11:59:55.000Z'),
      oldest_pending_at: new Date('2026-12-11T11:59:50.000Z'),
      pending_count: 1,
      attention_required_count: 0,
      last_error_code: null,
    }]) as never, {
      deploymentId: 'default',
      providerId: 'open-mercato/postgres',
      maxHeartbeatAgeMs: 30_000,
      maxPendingAgeMs: 60_000,
      now,
    })).resolves.toEqual({
      state: 'healthy',
      observedAt: '2026-12-11T11:59:55.000Z',
      attentionRequiredCount: 0,
    })
  })

  it('supports stale reconciliation, heartbeat upsert, and bounded batch pruning', async () => {
    const execute = jest.fn(async (sql: string) => {
      if (sql.includes("execution_state = 'attention_required'")) {
        return [{ id: 'occ-stale', scheduled_job_id: 'sched-1', tenant_id: null, organization_id: null, scope_type: 'system' }]
      }
      if (sql.includes('delete from scheduled_job_occurrences')) return [{ id: 'occ-old' }]
      if (sql.includes('delete from scheduler_trigger_heartbeats')) return [{ id: 'hb-old' }]
      return []
    })
    const em = { getConnection: () => ({ execute }), getTransactionContext: () => undefined }

    await expect(reconcileStaleClaimsInEm(em as never, { staleAfterMs: 60_000 })).resolves.toEqual({ attentionMarkedCount: 1 })
    await recordHeartbeatInEm(em as never, {
      deploymentId: 'default',
      providerId: 'open-mercato/postgres',
      processInstanceId: 'inst-1',
      oldestPendingAt: null,
      pendingCount: 0,
      attentionRequiredCount: 1,
      lastErrorCode: null,
    })
    await expect(pruneOperationalStateInEm(em as never, {
      settledRetentionMs: 60_000,
      heartbeatExpiryMs: 60_000,
      batchSize: 100,
    })).resolves.toEqual({ prunedOccurrences: 1, prunedHeartbeats: 1 })
  })
})
