import type { AwilixContainer } from 'awilix'
import {
  registerTelemetryErrorReporter,
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
  type TelemetryRuntime,
} from '../../telemetry/runtime'
import {
  CRUD_CONFLICT_METRIC_NAME,
  CRUD_CONFLICT_METRIC_UNIT,
  RECORD_LOCK_CONFLICT_CODE,
  recordCrudConflict,
  resolveGuardConflictKind,
} from '../conflict-metrics'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '../optimistic-lock-headers'
import { runMutationGuards, type MutationGuard, type MutationGuardInput } from '../mutation-guard-registry'
import { validateCrudMutationGuard } from '../mutation-guard'

function installTelemetryRecorder(overrides: Partial<TelemetryRuntime> = {}) {
  const points: TelemetryMetricPoint[] = []
  const reportError = jest.fn()
  registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    recordMetric: (point) => {
      points.push(point)
    },
    reportError,
    shutdown: async () => {},
    ...overrides,
  })
  return { points, reportError }
}

const baseGuardInput: MutationGuardInput = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  resourceKind: 'sales.order',
  resourceId: 'order-1',
  operation: 'update',
  requestMethod: 'PUT',
  requestHeaders: new Headers(),
}

afterEach(() => {
  resetTelemetryRuntime()
})

describe('recordCrudConflict', () => {
  it('emits om.crud.conflict counter with kind, path, and resource.kind', () => {
    const { points } = installTelemetryRecorder()

    expect(recordCrudConflict('optimistic_lock', 'sales.order', 'crud')).toBe(true)
    expect(points).toEqual([
      {
        kind: 'counter',
        name: CRUD_CONFLICT_METRIC_NAME,
        value: 1,
        unit: CRUD_CONFLICT_METRIC_UNIT,
        labels: {
          kind: 'optimistic_lock',
          path: 'crud',
          'resource.kind': 'sales.order',
        },
      },
    ])
  })

  it('omits resource.kind when missing, null, blank, or the generic resource fallback', () => {
    const { points } = installTelemetryRecorder()

    recordCrudConflict('unique_violation', undefined, 'crud')
    recordCrudConflict('foreign_key_violation', null, 'crud')
    recordCrudConflict('optimistic_lock', '   ', 'command')
    recordCrudConflict('optimistic_lock', 'resource', 'crud')

    expect(points).toEqual([
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'unique_violation', path: 'crud' },
      },
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'foreign_key_violation', path: 'crud' },
      },
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'optimistic_lock', path: 'command' },
      },
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'optimistic_lock', path: 'crud' },
      },
    ])
  })

  it('is a no-op returning false when telemetry is disabled', () => {
    resetTelemetryRuntime()
    expect(recordCrudConflict('optimistic_lock', 'sales.order', 'crud')).toBe(false)
  })

  it('isolates and reports sink failures via reportTelemetryError to both runtime and registered reporters', () => {
    const boom = new Error('metric sink down')
    const { reportError } = installTelemetryRecorder({
      recordMetric: () => {
        throw boom
      },
    })
    const registeredReporter = jest.fn()
    const unregister = registerTelemetryErrorReporter(registeredReporter)
    try {
      expect(recordCrudConflict('record_lock', 'customers.deal', 'crud')).toBe(false)
      const expectedContext = {
        module: 'crud',
        code: 'crud.conflict_metric_failed',
        attributes: {
          conflictKind: 'record_lock',
          path: 'crud',
          resourceKind: 'customers.deal',
        },
      }
      expect(reportError).toHaveBeenCalledTimes(1)
      expect(reportError).toHaveBeenCalledWith(boom, expectedContext)
      expect(registeredReporter).toHaveBeenCalledTimes(1)
      expect(registeredReporter).toHaveBeenCalledWith(boom, expectedContext)
    } finally {
      unregister()
    }
  })

  it('swallows nested reportError failures when runtime and registered error reporters throw', () => {
    installTelemetryRecorder({
      recordMetric: () => {
        throw new Error('metric sink down')
      },
      reportError: () => {
        throw new Error('error reporter down')
      },
    })
    const unregister = registerTelemetryErrorReporter(() => {
      throw new Error('registered reporter down')
    })
    try {
      expect(() => recordCrudConflict('optimistic_lock', 'sales.order', 'crud')).not.toThrow()
      expect(recordCrudConflict('optimistic_lock', 'sales.order', 'crud')).toBe(false)
    } finally {
      unregister()
    }
  })
})

describe('resolveGuardConflictKind', () => {
  it('maps 409 optimistic_lock_conflict and record_lock_conflict', () => {
    expect(resolveGuardConflictKind(409, { code: OPTIMISTIC_LOCK_CONFLICT_CODE })).toBe('optimistic_lock')
    expect(resolveGuardConflictKind(409, { code: RECORD_LOCK_CONFLICT_CODE })).toBe('record_lock')
  })

  it('returns null for 423 record_locked, non-409 statuses, and unrelated 409 codes', () => {
    expect(resolveGuardConflictKind(423, { code: 'record_locked' })).toBeNull()
    expect(resolveGuardConflictKind(423, { code: RECORD_LOCK_CONFLICT_CODE })).toBeNull()
    expect(resolveGuardConflictKind(422, { code: OPTIMISTIC_LOCK_CONFLICT_CODE })).toBeNull()
    expect(resolveGuardConflictKind(409, { code: 'duplicate_name' })).toBeNull()
    expect(resolveGuardConflictKind(409, undefined)).toBeNull()
  })
})

describe('runMutationGuards conflict counting', () => {
  it('counts 409 optimistic_lock_conflict and record_lock_conflict once each, ignoring 423 record_locked', async () => {
    const { points } = installTelemetryRecorder()

    const makeBlockingGuard = (status: number, code: string): MutationGuard => ({
      id: `test.${code}`,
      targetEntity: '*',
      operations: ['update'],
      validate: async () => ({ ok: false, status, body: { error: 'blocked', code } }),
    })

    await runMutationGuards([makeBlockingGuard(409, OPTIMISTIC_LOCK_CONFLICT_CODE)], baseGuardInput, { userFeatures: [] })
    await runMutationGuards([makeBlockingGuard(409, RECORD_LOCK_CONFLICT_CODE)], baseGuardInput, { userFeatures: [] })
    await runMutationGuards([makeBlockingGuard(423, 'record_locked')], baseGuardInput, { userFeatures: [] })
    await runMutationGuards([makeBlockingGuard(422, 'validation_failed')], baseGuardInput, { userFeatures: [] })

    expect(points).toEqual([
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'optimistic_lock', path: 'crud', 'resource.kind': 'sales.order' },
      },
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'record_lock', path: 'crud', 'resource.kind': 'sales.order' },
      },
    ])
  })

  it('still returns the 409 guard rejection cleanly when the telemetry metric sink throws', async () => {
    installTelemetryRecorder({
      recordMetric: () => {
        throw new Error('metric sink failed')
      },
    })

    const guard: MutationGuard = {
      id: 'test.optimistic_lock',
      targetEntity: '*',
      operations: ['update'],
      validate: async () => ({ ok: false, status: 409, body: { error: 'record_modified', code: OPTIMISTIC_LOCK_CONFLICT_CODE } }),
    }

    const res = await runMutationGuards([guard], baseGuardInput, { userFeatures: [] })
    expect(res.ok).toBe(false)
    expect(res.errorStatus).toBe(409)
    expect(res.errorBody).toEqual({ error: 'record_modified', code: OPTIMISTIC_LOCK_CONFLICT_CODE })
  })
})

describe('validateCrudMutationGuard (deprecated) conflict counting', () => {
  it('counts 409 guard conflicts and ignores 423 record_locked', async () => {
    const { points } = installTelemetryRecorder()

    const makeContainer = (result: { ok: false; status: number; body: Record<string, unknown> }) => ({
      resolve: (key: string) => {
        if (key === 'crudMutationGuardService') {
          return {
            validateMutation: async () => result,
            afterMutationSuccess: async () => {},
          }
        }
        throw new Error(`unregistered: ${key}`)
      },
    }) as unknown as AwilixContainer

    await validateCrudMutationGuard(
      makeContainer({ ok: false, status: 409, body: { code: OPTIMISTIC_LOCK_CONFLICT_CODE } }),
      { ...baseGuardInput, resourceId: 'order-1' },
    )
    await validateCrudMutationGuard(
      makeContainer({ ok: false, status: 423, body: { code: 'record_locked' } }),
      { ...baseGuardInput, resourceId: 'order-1' },
    )

    expect(points).toEqual([
      {
        kind: 'counter',
        name: 'om.crud.conflict',
        value: 1,
        unit: '{conflict}',
        labels: { kind: 'optimistic_lock', path: 'crud', 'resource.kind': 'sales.order' },
      },
    ])
  })
})
