import {
  assertOptimisticLock,
  enforceRecordGoneIsConflict,
  optimisticLockConflictFromUniqueViolation,
} from '../optimistic-lock-command'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { CrudHttpError } from '../errors'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_CONFLICT_ERROR,
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
  isNotYetSavedVersion,
} from '../optimistic-lock-headers'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryMetricPoint,
} from '../../telemetry/runtime'

const REAL_VERSION = '2026-12-05T10:00:00.000Z'
const CONSTRAINT = 'feature_toggle_overrides_toggle_tenant_unique'

function uniqueViolation(constraint: string): Error {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint,
  })
}

function headersWith(token: string): Headers {
  const headers = new Headers()
  headers.set(OPTIMISTIC_LOCK_HEADER_NAME, token)
  return headers
}

describe('OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION', () => {
  it('is the epoch in ISO form', () => {
    expect(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION).toBe(new Date(0).toISOString())
  })
})

describe('isNotYetSavedVersion', () => {
  it.each([
    OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    '1970-01-01T00:00:00Z',
    '1970-01-01T00:00:00.000+00:00',
    '  1970-01-01T00:00:00.000Z  ',
    new Date(0),
  ])('matches %p', (value) => {
    expect(isNotYetSavedVersion(value)).toBe(true)
  })

  it.each([null, undefined, '', 'not-a-date', REAL_VERSION, '1970-01-01T00:00:00.001Z', new Date(Number.NaN)])(
    'does not match %p',
    (value) => {
      expect(isNotYetSavedVersion(value)).toBe(false)
    },
  )
})

describe('reserved version against an existing row', () => {
  it('fails the version check with the real version as currentUpdatedAt', () => {
    let caught: unknown
    try {
      assertOptimisticLock({
        resourceKind: 'feature_toggles.feature_toggle_override',
        resourceId: 'override-1',
        expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        current: REAL_VERSION,
        envValue: 'all',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CrudHttpError)
    expect((caught as CrudHttpError).body).toEqual({
      error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      currentUpdatedAt: REAL_VERSION,
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
  })
})

describe('enforceRecordGoneIsConflict with the reserved version', () => {
  it('treats the header token as "expected absent" and does not throw', () => {
    expect(() =>
      enforceRecordGoneIsConflict({
        resourceKind: 'data_sync.schedule',
        resourceId: 'schedule-1',
        request: headersWith(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION),
        envValue: 'all',
      }),
    ).not.toThrow()
  })

  it('treats an explicit token as "expected absent"', () => {
    expect(() =>
      enforceRecordGoneIsConflict({
        resourceKind: 'data_sync.schedule',
        resourceId: 'schedule-1',
        expected: '1970-01-01T00:00:00Z',
        envValue: 'all',
      }),
    ).not.toThrow()
  })

  it('still answers 409 for a real version against a missing row', () => {
    expect(() =>
      enforceRecordGoneIsConflict({
        resourceKind: 'data_sync.schedule',
        resourceId: 'schedule-1',
        request: headersWith(REAL_VERSION),
        envValue: 'all',
      }),
    ).toThrow(CrudHttpError)
  })
})

describe('optimisticLockConflictFromUniqueViolation', () => {
  it('maps a unique violation to the standard 409 with the winner version', () => {
    const conflict = optimisticLockConflictFromUniqueViolation(uniqueViolation(CONSTRAINT), {
      expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      current: new Date(REAL_VERSION),
      constraintName: CONSTRAINT,
    })
    expect(conflict).toBeInstanceOf(CrudHttpError)
    expect(conflict?.status).toBe(409)
    expect(conflict?.body).toEqual({
      error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      currentUpdatedAt: REAL_VERSION,
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
  })

  it('echoes the expected version when the winner cannot be read', () => {
    const conflict = optimisticLockConflictFromUniqueViolation(uniqueViolation(CONSTRAINT), {
      expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      current: null,
    })
    expect(conflict?.body).toMatchObject({
      currentUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
  })

  it('finds the violation behind a wrapped driver error', () => {
    const wrapped = Object.assign(new Error('flush failed'), { cause: uniqueViolation(CONSTRAINT) })
    expect(
      optimisticLockConflictFromUniqueViolation(wrapped, {
        expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        constraintName: CONSTRAINT,
      }),
    ).toBeInstanceOf(CrudHttpError)
  })

  it('maps the MikroORM exception that wraps a real pg unique violation', () => {
    const pgError = Object.assign(new Error(`duplicate key value violates unique constraint "${CONSTRAINT}"`), {
      code: '23505',
      constraint: CONSTRAINT,
      detail: 'Key (toggle_id, tenant_id) already exists.',
    })
    const conflict = optimisticLockConflictFromUniqueViolation(new UniqueConstraintViolationException(pgError), {
      expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      constraintName: CONSTRAINT,
    })
    expect(conflict?.status).toBe(409)
  })

  it('returns null for a violation of a different constraint', () => {
    expect(
      optimisticLockConflictFromUniqueViolation(uniqueViolation('some_other_unique'), {
        expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        constraintName: CONSTRAINT,
      }),
    ).toBeNull()
  })

  it('returns null for an error that is not a unique violation', () => {
    expect(
      optimisticLockConflictFromUniqueViolation(new Error('connection reset'), {
        expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      }),
    ).toBeNull()
  })

  it('returns null when no expected version was sent', () => {
    expect(
      optimisticLockConflictFromUniqueViolation(uniqueViolation(CONSTRAINT), { expected: null }),
    ).toBeNull()
  })

  it('emits om.crud.conflict omitting resource.kind when not provided and including it when provided', () => {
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
    try {
      const noResource = optimisticLockConflictFromUniqueViolation(uniqueViolation(CONSTRAINT), {
        expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        constraintName: CONSTRAINT,
      })
      expect(noResource?.status).toBe(409)

      const withResource = optimisticLockConflictFromUniqueViolation(uniqueViolation(CONSTRAINT), {
        expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        constraintName: CONSTRAINT,
        resourceKind: 'feature_toggles.feature_toggle_override',
      })
      expect(withResource?.status).toBe(409)

      // Non-matching constraint emits zero counters.
      expect(
        optimisticLockConflictFromUniqueViolation(uniqueViolation('other_constraint'), {
          expected: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
          constraintName: CONSTRAINT,
        }),
      ).toBeNull()

      expect(points).toEqual([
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
          labels: { kind: 'optimistic_lock', path: 'command', 'resource.kind': 'feature_toggles.feature_toggle_override' },
        },
      ])
    } finally {
      resetTelemetryRuntime()
    }
  })
})
