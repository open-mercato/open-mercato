import widget from '../widgets/injection/record-locking/widget'
import {
  RECORD_LOCK_VALIDATION_UNAVAILABLE_CODE,
  validateBeforeSave,
} from '../widgets/injection/record-locking/widget.client'
import {
  clearRecordLockFormState,
  getRecordLockFormState,
  setRecordLockFormState,
  type RecordLockUiConflict,
  type RecordLockUiView,
} from '@open-mercato/enterprise/modules/record_locks/lib/clientLockStore'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))

const mockedApiCall = apiCall as jest.MockedFunction<typeof apiCall>

function buildApiResult(result: Record<string, unknown> | null, status: number, headers?: HeadersInit) {
  return {
    ok: status < 400,
    status,
    result,
    response: new Response(result ? JSON.stringify(result) : null, { status, headers }),
    cacheStatus: null,
  }
}

describe('record lock validate outage handling', () => {
  const formId = 'record-lock:validate-outage-form'
  const resourceKind = 'customers.deal'
  const resourceId = 'b0000000-0000-4000-8000-000000000001'
  const lock: RecordLockUiView = {
    id: 'c0000000-0000-4000-8000-000000000001',
    resourceKind,
    resourceId,
    token: 'lock-token',
    strategy: 'optimistic',
    status: 'active',
    lockedByUserId: 'user-1',
    baseActionLogId: 'd0000000-0000-4000-8000-000000000001',
    lockedAt: '2026-11-30T10:00:00.000Z',
    lastHeartbeatAt: '2026-11-30T10:00:00.000Z',
    expiresAt: '2026-11-30T10:05:00.000Z',
  }
  const conflict: RecordLockUiConflict = {
    id: 'a0000000-0000-4000-8000-000000000001',
    resourceKind,
    resourceId,
    baseActionLogId: 'd0000000-0000-4000-8000-000000000001',
    incomingActionLogId: 'd0000000-0000-4000-8000-000000000002',
    allowIncomingOverride: true,
    canOverrideIncoming: true,
    resolutionOptions: ['accept_mine'],
    changes: [],
  }

  beforeEach(() => {
    clearRecordLockFormState(formId)
    mockedApiCall.mockReset()
    setRecordLockFormState(formId, {
      formId,
      resourceKind,
      resourceId,
      lock,
      latestActionLogId: lock.baseActionLogId,
      conflict: null,
      pendingConflictId: null,
      pendingResolution: 'normal',
      pendingResolutionArmed: false,
    })
  })

  test('a 5xx from /validate surfaces a non-conflict error and leaves conflict state untouched', async () => {
    mockedApiCall.mockResolvedValueOnce(buildApiResult({ error: 'Internal server error' }, 500))

    const result = await widget.eventHandlers!.onBeforeSave!({ title: 'Updated' }, { formId })

    expect(result).toEqual({
      ok: false,
      message: 'record_locks.errors.validation_unavailable',
      details: { code: RECORD_LOCK_VALIDATION_UNAVAILABLE_CODE },
    })
    const state = getRecordLockFormState(formId)
    expect(state?.conflict).toBeNull()
    expect(state?.pendingConflictId).toBeNull()
    expect(state?.lock).toEqual(lock)
  })

  test('a 5xx with an empty body is treated as an outage, not a conflict', async () => {
    mockedApiCall.mockResolvedValueOnce(buildApiResult(null, 503))

    const validation = await validateBeforeSave({}, { formId })

    expect(validation).toEqual({ ok: false, status: 503, code: RECORD_LOCK_VALIDATION_UNAVAILABLE_CODE })
    expect(getRecordLockFormState(formId)?.conflict).toBeNull()
  })

  test('a network error surfaces a non-conflict error and leaves conflict state untouched', async () => {
    mockedApiCall.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const result = await widget.eventHandlers!.onBeforeSave!({ title: 'Updated' }, { formId })

    expect(result).toEqual({
      ok: false,
      message: 'record_locks.errors.validation_unavailable',
      details: { code: RECORD_LOCK_VALIDATION_UNAVAILABLE_CODE },
    })
    expect(getRecordLockFormState(formId)?.conflict).toBeNull()
  })

  test('a network error without a formId also avoids the conflict path', async () => {
    mockedApiCall.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const result = await widget.eventHandlers!.onBeforeSave!(
      { id: resourceId },
      { resourceKind, resourceId },
    )

    expect(result.ok).toBe(false)
    expect(result.details).toEqual({ code: RECORD_LOCK_VALIDATION_UNAVAILABLE_CODE })
  })

  test('a genuine conflict keeps the record_lock_conflict response and stores the conflict', async () => {
    mockedApiCall.mockResolvedValueOnce(buildApiResult({
      ok: false,
      status: 409,
      code: 'record_lock_conflict',
      lock,
      conflict,
      latestActionLogId: conflict.incomingActionLogId,
    }, 200))

    const result = await widget.eventHandlers!.onBeforeSave!({ title: 'Updated' }, { formId })

    expect(result).toEqual({
      ok: false,
      message: 'Record conflict detected',
      details: {
        code: 'record_lock_conflict',
        lock,
        conflict,
        latestActionLogId: conflict.incomingActionLogId,
      },
    })
    const state = getRecordLockFormState(formId)
    expect(state?.conflict).toEqual(conflict)
    expect(state?.pendingConflictId).toBe(conflict.id)
  })

  test('a 5xx that still carries a conflict payload keeps the conflict path', async () => {
    mockedApiCall.mockResolvedValueOnce(buildApiResult({ ok: false, code: 'record_lock_conflict', lock, conflict }, 500))

    const result = await widget.eventHandlers!.onBeforeSave!({ title: 'Updated' }, { formId })

    expect(result.ok).toBe(false)
    expect(result.details).toMatchObject({ code: 'record_lock_conflict', conflict })
  })

  test.each([true, false])('forwards the reviewed version only when the armed conflict matches (%s)', async (sameConflict) => {
    const reviewedUpdatedAt = '2026-12-02T10:00:00.000Z'
    mockedApiCall.mockResolvedValueOnce(buildApiResult({
      ok: false,
      status: 409,
      code: 'record_lock_conflict',
      lock,
      conflict,
    }, 200, { [OPTIMISTIC_LOCK_HEADER_NAME]: reviewedUpdatedAt }))

    await widget.eventHandlers!.onBeforeSave!({ title: 'Updated' }, { formId })
    expect(getRecordLockFormState(formId)?.conflict?.reviewedUpdatedAt).toBe(reviewedUpdatedAt)

    setRecordLockFormState(formId, {
      pendingConflictId: sameConflict ? conflict.id : resourceId,
      pendingResolution: 'accept_mine',
      pendingResolutionArmed: true,
    })
    mockedApiCall.mockResolvedValueOnce(buildApiResult({ ok: true, lock }, 200))

    const validation = await widget.eventHandlers!.onBeforeSave!({ title: 'Updated' }, { formId })

    expect(validation.ok).toBe(true)
    expect(validation.requestHeaders?.[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(sameConflict ? reviewedUpdatedAt : undefined)
    expect(getRecordLockFormState(formId)?.pendingResolutionArmed).toBe(false)
  })
})
