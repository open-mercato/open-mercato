import type { AwilixContainer } from 'awilix'
import { createOptimisticLockGuardService } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { bridgeLegacyGuard, runMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '@open-mercato/shared/lib/telemetry/runtime'
import { createRecordLockCrudMutationGuardService } from '../lib/crudMutationGuardService'
import type { RecordLockService } from '../lib/recordLockService'
import { DEFAULT_RECORD_LOCK_SETTINGS } from '../lib/config'

const ENABLED_SETTINGS = { ...DEFAULT_RECORD_LOCK_SETTINGS, enabledResources: ['customers.deal'] }

function installMetricRecorder() {
  const points: TelemetryMetricPoint[] = []
  registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    recordMetric: (point) => {
      points.push(point)
    },
    reportError: () => {},
    shutdown: async () => {},
  })
  return points
}

function makeContainerFor(service: ReturnType<typeof createRecordLockCrudMutationGuardService>): AwilixContainer {
  return {
    resolve: (key: string) => {
      if (key === 'crudMutationGuardService') return service
      throw new Error(`unregistered: ${key}`)
    },
  } as unknown as AwilixContainer
}

function makeGuardInput(headers: Headers) {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    resourceKind: 'customers.deal',
    resourceId: 'deal-1',
    operation: 'update' as const,
    requestMethod: 'PUT',
    requestHeaders: headers,
    mutationPayload: { id: 'deal-1', title: 'Updated' },
  }
}

afterEach(() => {
  resetTelemetryRuntime()
})

describe('record_locks om.crud.conflict telemetry', () => {
  test('floor conflict overridden by keep-mine emits ZERO om.crud.conflict counters', async () => {
    const points = installMetricRecorder()

    const ossFloor = createOptimisticLockGuardService({
      getEm: () => ({}) as never,
      envValue: 'all',
      readers: { 'customers.deal': async () => '2026-12-10T10:05:00.000Z' },
    })

    const recordLockService = {
      getSettings: jest.fn().mockResolvedValue(ENABLED_SETTINGS),
      canKeepMineOverrideStaleVersion: jest.fn().mockResolvedValue(true),
      validateMutation: jest.fn().mockResolvedValue({
        ok: true,
        enabled: true,
        resourceEnabled: true,
        strategy: 'optimistic',
        shouldReleaseOnSuccess: false,
        lock: null,
        latestActionLogId: null,
      }),
      emitIncomingChangesNotificationAfterMutation: jest.fn().mockResolvedValue(undefined),
      releaseAfterMutation: jest.fn().mockResolvedValue(undefined),
    } as unknown as RecordLockService

    const service = createRecordLockCrudMutationGuardService(recordLockService, ossFloor, { envValue: 'all' })
    const bridged = bridgeLegacyGuard(makeContainerFor(service))
    expect(bridged).not.toBeNull()

    const headers = new Headers({
      [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T10:00:00.000Z',
      'x-om-record-lock-conflict-id': 'conflict-1',
      'x-om-record-lock-resolution': 'accept_mine',
    })

    const result = await runMutationGuards([bridged!], makeGuardInput(headers), { userFeatures: [] })
    expect(result.ok).toBe(true)
    expect(points).toHaveLength(0)
  })

  test('non-overridden floor conflict emits ONE optimistic_lock counter', async () => {
    const points = installMetricRecorder()

    const ossFloor = createOptimisticLockGuardService({
      getEm: () => ({}) as never,
      envValue: 'all',
      readers: { 'customers.deal': async () => '2026-12-10T10:05:00.000Z' },
    })

    const recordLockService = {
      getSettings: jest.fn().mockResolvedValue(ENABLED_SETTINGS),
      canKeepMineOverrideStaleVersion: jest.fn().mockResolvedValue(false),
      validateMutation: jest.fn(),
    } as unknown as RecordLockService

    const service = createRecordLockCrudMutationGuardService(recordLockService, ossFloor, { envValue: 'all' })
    const bridged = bridgeLegacyGuard(makeContainerFor(service))

    const headers = new Headers({
      [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T10:00:00.000Z',
    })

    const result = await runMutationGuards([bridged!], makeGuardInput(headers), { userFeatures: [] })
    expect(result.ok).toBe(false)
    expect(result.errorStatus).toBe(409)
    expect(points).toEqual([
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'optimistic_lock', path: 'crud', 'resource.kind': 'customers.deal' },
      },
    ])
  })

  test('enterprise record_lock_conflict (409) emits ONE record_lock counter', async () => {
    const points = installMetricRecorder()

    const ossFloor = createOptimisticLockGuardService({
      getEm: () => ({}) as never,
      envValue: 'all',
      readers: { 'customers.deal': async () => '2026-12-10T10:05:00.000Z' },
    })

    const recordLockService = {
      getSettings: jest.fn().mockResolvedValue(ENABLED_SETTINGS),
      validateMutation: jest.fn().mockResolvedValue({
        ok: false,
        status: 409,
        error: 'Record was modified by another user',
        code: 'record_lock_conflict',
        lock: null,
        conflict: { id: 'conflict-1' },
      }),
    } as unknown as RecordLockService

    const service = createRecordLockCrudMutationGuardService(recordLockService, ossFloor, { envValue: 'all' })
    const bridged = bridgeLegacyGuard(makeContainerFor(service))

    const headers = new Headers({
      [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T10:05:00.000Z',
    })

    const result = await runMutationGuards([bridged!], makeGuardInput(headers), { userFeatures: [] })
    expect(result.ok).toBe(false)
    expect(result.errorStatus).toBe(409)
    expect(points).toEqual([
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'record_lock', path: 'crud', 'resource.kind': 'customers.deal' },
      },
    ])
  })

  test('enterprise 423 record_locked emits ZERO om.crud.conflict counters', async () => {
    const points = installMetricRecorder()

    const ossFloor = createOptimisticLockGuardService({
      getEm: () => ({}) as never,
      envValue: 'all',
      readers: { 'customers.deal': async () => '2026-12-10T10:05:00.000Z' },
    })

    const recordLockService = {
      getSettings: jest.fn().mockResolvedValue(ENABLED_SETTINGS),
      validateMutation: jest.fn().mockResolvedValue({
        ok: false,
        status: 423,
        error: 'Record is currently locked',
        code: 'record_locked',
        lock: { id: 'lock-1' },
        conflict: null,
      }),
    } as unknown as RecordLockService

    const service = createRecordLockCrudMutationGuardService(recordLockService, ossFloor, { envValue: 'all' })
    const bridged = bridgeLegacyGuard(makeContainerFor(service))

    const headers = new Headers({
      [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-10T10:05:00.000Z',
    })

    const result = await runMutationGuards([bridged!], makeGuardInput(headers), { userFeatures: [] })
    expect(result.ok).toBe(false)
    expect(result.errorStatus).toBe(423)
    expect(points).toHaveLength(0)
  })
})
