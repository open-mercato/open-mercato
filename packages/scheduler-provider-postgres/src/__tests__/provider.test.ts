import {
  assertSchedulerTriggerProviderContract,
  SchedulerTriggerProviderError,
  type SchedulerActiveClockCallbacks,
} from '@open-mercato/scheduler/trigger-provider'
import {
  createPostgresSchedulerTriggerProvider,
  postgresSchedulerTriggerProvider,
  POSTGRES_TRIGGER_PROVIDER_ID,
} from '../index'
import packageJson from '../../package.json' with { type: 'json' }

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

describe('@open-mercato/scheduler-provider-postgres conformance', () => {
  it('satisfies the v1 scheduler trigger provider contract', async () => {
    const provider = createPostgresSchedulerTriggerProvider({
      deploymentId: 'test-deployment',
      processInstanceId: 'test-instance-1',
      pollIntervalMs: 100,
    })
    assertSchedulerTriggerProviderContract(provider)
    expect(postgresSchedulerTriggerProvider.packageVersion).toBe(packageJson.version)
    expect(provider.packageVersion).toBe(packageJson.version)
    expect(provider.id).toBe(POSTGRES_TRIGGER_PROVIDER_ID)
    expect(postgresSchedulerTriggerProvider.packageVersion).toBe(packageJson.version)
    expect(provider.packageVersion).toBe(packageJson.version)
    expect(provider.capabilities.activeClock).toBe(true)
    expect(provider.capabilities.requiredExecutionBaseline).toBe('async')
    await provider.reconcile({ kind: 'remove', scheduleId: 'sched-1' })
    await expect(provider.getNextRun({ scheduleId: 'sched-1' })).resolves.toBeNull()
    await provider.close()
  })
})

describe('@open-mercato/scheduler-provider-postgres active-clock lifecycle', () => {
  it('validates settings and rejects invalid configuration with stable code', () => {
    expect(() => createPostgresSchedulerTriggerProvider({ pollIntervalMs: 1 })).toThrow(SchedulerTriggerProviderError)
    try {
      createPostgresSchedulerTriggerProvider({ batchSize: 0 })
    } catch (error) {
      expect(error).toBeInstanceOf(SchedulerTriggerProviderError)
      expect((error as SchedulerTriggerProviderError).code).toBe('invalid_configuration')
    }
  })

  it('returns unknown when no deployment health reader is supplied and delegates when present', async () => {
    const provider = postgresSchedulerTriggerProvider.createProvider({
      settings: { deploymentId: 'dep-1', processInstanceId: 'inst-1', maxHeartbeatAgeMs: 15_000, maxPendingAgeMs: 45_000 },
    })
    const resolved = await provider

    await expect(resolved.checkHealth()).resolves.toEqual({
      state: 'unknown',
      observedAt: null,
      reasonCode: 'health_reader_unavailable',
    })

    const readDeploymentHealth = jest.fn(async () => ({
      state: 'healthy' as const,
      observedAt: '2026-12-11T12:00:00.000Z',
      attentionRequiredCount: 0,
    }))
    await expect(resolved.checkHealth({ callbacks: { readDeploymentHealth } })).resolves.toEqual({
      state: 'healthy',
      observedAt: '2026-12-11T12:00:00.000Z',
      attentionRequiredCount: 0,
    })
    expect(readDeploymentHealth).toHaveBeenCalledWith(expect.objectContaining({
      deploymentId: 'dep-1',
      providerId: POSTGRES_TRIGGER_PROVIDER_ID,
      maxHeartbeatAgeMs: 15_000,
      maxPendingAgeMs: 45_000,
    }))
    await resolved.close()
  })

  it('reports tick and heartbeat failures without their connection details', async () => {
    const provider = createPostgresSchedulerTriggerProvider({ pollIntervalMs: 50 })
    const controller = new AbortController()
    const connectionError = new Error('Failed to connect to postgres://user:secret@db.example/app')
    const callbacks: SchedulerActiveClockCallbacks = {
      reserveDueOccurrences: jest.fn(async () => { throw connectionError }),
      publishPendingOccurrences: jest.fn(),
      reconcileStaleClaims: jest.fn(),
      recordHeartbeat: jest.fn(async () => {
        controller.abort()
        throw connectionError
      }),
    }

    try {
      await provider.start!({ signal: controller.signal, callbacks })
      expect(mockReportError).toHaveBeenCalledWith(
        new Error('[internal] PostgreSQL scheduler controller tick failed'),
        expect.objectContaining({ code: 'scheduler.postgres_tick_failed' }),
      )
      expect(mockReportError).toHaveBeenCalledWith(
        new Error('[internal] Failed to write PostgreSQL scheduler heartbeat'),
        expect.objectContaining({ code: 'scheduler.postgres_heartbeat_failed' }),
      )
    } finally {
      controller.abort()
      await provider.close()
    }
  })

  it('drives reserve, publish, reconcile, prune, and heartbeat callbacks and stops cleanly on abort', async () => {
    const provider = createPostgresSchedulerTriggerProvider({
      deploymentId: 'dep-2',
      processInstanceId: 'inst-2',
      pollIntervalMs: 50,
      heartbeatIntervalMs: 500,
      pruneIntervalMs: 1_000,
    })

    const abortController = new AbortController()
    const callbacks: SchedulerActiveClockCallbacks = {
      reserveDueOccurrences: jest.fn(async () => ({ reservedCount: 1, skippedCount: 0 })),
      publishPendingOccurrences: jest.fn(async () => ({
        publishedCount: 1,
        failedCount: 0,
        oldestPendingAt: null,
        pendingCount: 0,
        attentionRequiredCount: 0,
      })),
      reconcileStaleClaims: jest.fn(async () => ({ attentionMarkedCount: 0 })),
      recordHeartbeat: jest.fn(async () => {
        abortController.abort()
      }),
      pruneOperationalState: jest.fn(async () => ({ prunedOccurrences: 0, prunedHeartbeats: 0 })),
    }

    await provider.start!({ signal: abortController.signal, callbacks })

    expect(callbacks.reserveDueOccurrences).toHaveBeenCalledTimes(1)
    expect(callbacks.publishPendingOccurrences).toHaveBeenCalledTimes(1)
    expect(callbacks.reconcileStaleClaims).toHaveBeenCalledTimes(1)
    expect(callbacks.recordHeartbeat).toHaveBeenCalledWith(expect.objectContaining({
      deploymentId: 'dep-2',
      providerId: POSTGRES_TRIGGER_PROVIDER_ID,
      processInstanceId: 'inst-2',
      pendingCount: 0,
      attentionRequiredCount: 0,
      lastErrorCode: null,
    }))
    expect(callbacks.pruneOperationalState).toHaveBeenCalledTimes(1)
    await provider.close()
  })
})
