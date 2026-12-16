import {
  assertSchedulerTriggerProviderContract,
  SchedulerTriggerProviderError,
  type SchedulerActiveClockCallbacks,
} from '@open-mercato/scheduler/trigger-provider'
import {
  createLocalSchedulerTriggerProvider,
  LOCAL_TRIGGER_PROVIDER_ID,
  schedulerTriggerProvider,
} from '../index'
import packageJson from '../../package.json' with { type: 'json' }

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

describe('@open-mercato/scheduler-provider-local conformance', () => {
  it('satisfies the v1 scheduler trigger provider contract', async () => {
    const provider = createLocalSchedulerTriggerProvider({ pollIntervalMs: 500 })
    assertSchedulerTriggerProviderContract(provider)
    expect(schedulerTriggerProvider.packageVersion).toBe(packageJson.version)
    expect(provider.packageVersion).toBe(packageJson.version)
    expect(provider.id).toBe(LOCAL_TRIGGER_PROVIDER_ID)
    expect(schedulerTriggerProvider.packageVersion).toBe(packageJson.version)
    expect(provider.packageVersion).toBe(packageJson.version)
    expect(provider.capabilities.activeClock).toBe(true)
    expect(provider.capabilities.requiredExecutionBaseline).toBe('local')
    await provider.reconcile({ kind: 'remove', scheduleId: 'sched-1' })
    await expect(provider.getNextRun({ scheduleId: 'sched-1' })).resolves.toBeNull()
    const health = await provider.checkHealth()
    expect(health.state).toBe('healthy')
    expect(typeof health.observedAt).toBe('string')
    await provider.close()
  })

  it('validates settings and rejects invalid pollIntervalMs with invalid_configuration', () => {
    expect(() => createLocalSchedulerTriggerProvider({ pollIntervalMs: 10 })).toThrow(SchedulerTriggerProviderError)
    try {
      createLocalSchedulerTriggerProvider(undefined, { SCHEDULER_POLL_INTERVAL_MS: 'not-a-number' })
    } catch (error) {
      expect(error).toBeInstanceOf(SchedulerTriggerProviderError)
      expect((error as SchedulerTriggerProviderError).code).toBe('invalid_configuration')
    }
  })

  it('runs a cancellable local polling loop via host callbacks', async () => {
    const provider = await schedulerTriggerProvider.createProvider({
      settings: { pollIntervalMs: 100, processInstanceId: 'local-inst-1' },
    })
    const abort = new AbortController()
    const callbacks: SchedulerActiveClockCallbacks = {
      reserveDueOccurrences: jest.fn(async () => {
        abort.abort()
        return { reservedCount: 1, skippedCount: 0 }
      }),
      publishPendingOccurrences: jest.fn(async () => ({
        publishedCount: 0,
        failedCount: 0,
        oldestPendingAt: null,
        pendingCount: 0,
        attentionRequiredCount: 0,
      })),
      recordHeartbeat: jest.fn(async () => undefined),
    }

    await provider.start!({ signal: abort.signal, callbacks })
    expect(callbacks.reserveDueOccurrences).toHaveBeenCalledTimes(1)
    await provider.close()
  })

  it('reports a non-abort poll failure and retries even if telemetry throws', async () => {
    jest.useFakeTimers()
    const provider = createLocalSchedulerTriggerProvider({ pollIntervalMs: 100 })
    const abort = new AbortController()
    mockReportError.mockImplementationOnce(() => { throw new Error('telemetry unavailable') })
    const reserveDueOccurrences = jest.fn()
      .mockRejectedValueOnce(new Error('host poll failed'))
      .mockImplementationOnce(async () => {
        abort.abort()
        throw new Error('aborted')
      })
    const started = provider.start!({
      signal: abort.signal,
      callbacks: {
        reserveDueOccurrences,
        publishPendingOccurrences: jest.fn(),
        recordHeartbeat: jest.fn(),
      },
    })
    try {
      await jest.advanceTimersByTimeAsync(100)
      await started
      expect(reserveDueOccurrences).toHaveBeenCalledTimes(2)
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ code: 'scheduler.local_trigger_poll_failed' }),
      )
    } finally {
      abort.abort()
      await provider.close()
      jest.useRealTimers()
    }
  })
})
