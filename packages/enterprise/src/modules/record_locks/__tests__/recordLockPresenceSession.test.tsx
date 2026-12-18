/** @jest-environment jsdom */
import * as React from 'react'
<<<<<<< HEAD
import { act, cleanup, render, waitFor } from '@testing-library/react'
=======
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { BACKEND_MUTATION_ERROR_EVENT, dispatchBackendMutationError } from '@open-mercato/ui/backend/injection/mutationEvents'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import recordLockWidget from '../widgets/injection/record-locking/widget'
import RecordLockingWidget from '../widgets/injection/record-locking/widget.client'
import {
  clearRecordLockFormState,
  getRecordLockFormState,
  setRecordLockFormState,
  type RecordLockUiView,
} from '../lib/clientLockStore'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('next/navigation', () => ({ useSearchParams: () => null }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}))
jest.mock('@open-mercato/core/modules/audit_logs/lib/display-helpers', () => ({
  ChangedFieldsTable: () => null,
}))

const mockedApiCall = apiCall as jest.MockedFunction<typeof apiCall>
const context = {
  formId: 'record-lock:sales.quote:quote-1',
  resourceKind: 'sales.quote',
  resourceId: 'quote-1',
}
const lock: RecordLockUiView = {
  id: 'lock-1',
  resourceKind: context.resourceKind,
  resourceId: context.resourceId,
  token: 'token-1',
  strategy: 'optimistic',
  status: 'active',
  lockedByUserId: 'user-1',
  baseActionLogId: 'log-1',
  lockedAt: '2026-10-13T10:00:00.000Z',
  lastHeartbeatAt: '2026-10-13T10:00:00.000Z',
  expiresAt: '2026-10-13T10:05:00.000Z',
}

function buildApiResult(result: Record<string, unknown>, status = 200) {
  return {
    ok: status < 400,
    status,
    result,
    response: { status } as Response,
    cacheStatus: null,
  }
}

async function mountOwnedRecord() {
  mockedApiCall.mockImplementation(async () => buildApiResult({
    ok: true,
    acquired: true,
    lock,
    latestActionLogId: 'log-1',
    currentUserId: 'user-1',
    heartbeatSeconds: 30,
  }))
  const mounted = render(<RecordLockingWidget context={context} data={{}} />)
  await waitFor(() => expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-1'))
  return mounted
}

describe('record-lock presence session freshness', () => {
  beforeEach(() => {
    clearRecordLockFormState(context.formId)
    mockedApiCall.mockReset()
  })

  afterEach(() => {
    cleanup()
    clearRecordLockFormState(context.formId)
  })

  test.each([200, 423])('ignores a delayed presence response with status %s after the session rotates', async (status) => {
    await mountOwnedRecord()
    let completePresence: (result: ReturnType<typeof buildApiResult>) => void = () => undefined
    mockedApiCall.mockImplementationOnce(() => new Promise((resolve) => { completePresence = resolve }))
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    await act(async () => {
      setRecordLockFormState(context.formId, {
        lock: { ...lock, id: 'lock-2', token: 'token-2', baseActionLogId: 'log-2' },
        latestActionLogId: 'log-2',
      })
    })
    const freshState = getRecordLockFormState(context.formId)

    await act(async () => {
      completePresence(buildApiResult({
        ok: status === 200,
        lock: status === 200 ? lock : { ...lock, token: null, lockedByUserId: 'user-2' },
        latestActionLogId: 'log-1',
      }, status))
    })

    expect(getRecordLockFormState(context.formId)).toBe(freshState)
    expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-2')
    expect(getRecordLockFormState(context.formId)?.latestActionLogId).toBe('log-2')
  })

  test('keeps the baseline pinned when presence returns the same session with a newer action log', async () => {
    await mountOwnedRecord()
    mockedApiCall.mockResolvedValueOnce(buildApiResult({ ok: true, lock, latestActionLogId: 'foreign-log' }))

    await act(async () => { window.dispatchEvent(new Event('focus')) })

    expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-1')
    expect(getRecordLockFormState(context.formId)?.latestActionLogId).toBe('log-1')
  })

  test.each([null, 'log-1'])('preserves an initialized %s baseline when presence reacquires a new token', async (baseline) => {
    await mountOwnedRecord()
    await act(async () => { setRecordLockFormState(context.formId, { latestActionLogId: baseline }) })
    mockedApiCall.mockResolvedValueOnce(buildApiResult({
      ok: true,
      lock: { ...lock, token: 'token-2', id: 'lock-2' },
      latestActionLogId: 'foreign-log',
    }))

    await act(async () => { window.dispatchEvent(new Event('focus')) })

    expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-2')
    expect(getRecordLockFormState(context.formId)?.latestActionLogId).toBe(baseline)
  })

  test('does not recreate state when a pending presence request finishes after unmount', async () => {
    const mounted = await mountOwnedRecord()
    let completePresence: (result: ReturnType<typeof buildApiResult>) => void = () => undefined
    mockedApiCall.mockImplementationOnce(() => new Promise((resolve) => { completePresence = resolve }))
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    mounted.unmount()

    await act(async () => { completePresence(buildApiResult({ ok: true, lock, latestActionLogId: 'log-1' })) })

    expect(getRecordLockFormState(context.formId)).toBeNull()
  })

  test('ignores an initial acquire response that arrives after the session advances', async () => {
    let completeInitialAcquire: (result: ReturnType<typeof buildApiResult>) => void = () => undefined
    mockedApiCall
      .mockImplementationOnce(() => new Promise((resolve) => { completeInitialAcquire = resolve }))
      .mockResolvedValue(buildApiResult({ ok: true, lock, latestActionLogId: 'log-1' }))
    render(<RecordLockingWidget context={context} data={{}} />)
    await waitFor(() => expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-1'))
    await act(async () => {
      setRecordLockFormState(context.formId, {
        lock: { ...lock, id: 'lock-2', token: 'token-2' },
        latestActionLogId: 'log-2',
      })
    })
    const freshState = getRecordLockFormState(context.formId)

    await act(async () => { completeInitialAcquire(buildApiResult({ ok: true, lock, latestActionLogId: 'log-1' })) })

    expect(getRecordLockFormState(context.formId)).toBe(freshState)
  })

  test.each(['inferred', 'explicit'] as const)(
    'shares one session across the shell and an %s second widget, and releases once on final unmount',
    async (secondContext) => {
      mockedApiCall.mockResolvedValue(buildApiResult({
        ok: true,
        acquired: true,
        lock,
        latestActionLogId: 'log-1',
        currentUserId: 'user-1',
      }))
      const inferredContext = { path: `/backend/sales/quotes/${context.resourceId}` }
      const mounted = render(
        <>
          <RecordLockingWidget context={inferredContext} data={{}} />
          <RecordLockingWidget context={secondContext === 'explicit' ? context : inferredContext} data={{}} />
        </>,
      )
      await waitFor(() => expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-1'))
      mockedApiCall.mockClear()

      await act(async () => { window.dispatchEvent(new Event('focus')) })

      expect(mockedApiCall).toHaveBeenCalledTimes(1)
      expect(mockedApiCall.mock.calls[0][0]).toBe('/api/record_locks/acquire')
      expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-1')
      mockedApiCall.mockClear()
      mounted.unmount()

      expect(mockedApiCall).toHaveBeenCalledTimes(1)
      expect(mockedApiCall.mock.calls[0][0]).toBe('/api/record_locks/release')
      expect(JSON.parse(String(mockedApiCall.mock.calls[0][1]?.body)).token).toBe('token-1')
      expect(getRecordLockFormState(context.formId)).toBeNull()
    },
  )
  test('hands off catalog.product ownership from page-level context to CrudForm without releasing the server lock and supports consecutive saves', async () => {
    const productId = 'b0000000-0000-4000-8000-000000000052'
    const pageContext = { resourceKind: 'catalog.product', resourceId: productId }
    const formContext = { formId: 'product-edit-form', resourceKind: 'catalog.product', resourceId: productId }
    const pageFormId = `record-lock:catalog.product:${productId}`
    let currentBaseline = 'log-1'
    let lockSeq = 1
    mockedApiCall.mockImplementation(async (url, options) => {
      const body = JSON.parse(String(options?.body ?? '{}'))
      if (url === '/api/record_locks/acquire') {
        const nextLock = { ...lock, id: `lock-${lockSeq}`, token: `token-${lockSeq}`, resourceKind: 'catalog.product', resourceId: productId, baseActionLogId: currentBaseline }
        return buildApiResult({ ok: true, acquired: true, lock: nextLock, latestActionLogId: currentBaseline, currentUserId: 'user-1' })
      }
      if (url === '/api/record_locks/validate') {
        if (body.baseLogId !== currentBaseline) {
          return buildApiResult({ ok: false, code: 'record_lock_conflict', conflict: { id: 'c-1', resourceKind: 'catalog.product', resourceId: productId, baseActionLogId: body.baseLogId, incomingActionLogId: currentBaseline, allowIncomingOverride: true, canOverrideIncoming: true, resolutionOptions: ['accept_mine'], changes: [] } }, 409)
        }
        return buildApiResult({ ok: true, latestActionLogId: currentBaseline, lock: { ...lock, id: `lock-${lockSeq}`, token: null, resourceKind: 'catalog.product', resourceId: productId, baseActionLogId: currentBaseline } })
      }
      return buildApiResult({ ok: true, released: true })
    })

    const mounted = render(<RecordLockingWidget context={pageContext} data={{}} />)
    try {
      await waitFor(() => expect(getRecordLockFormState(pageFormId)?.lock?.token).toBe('token-1'))
      mockedApiCall.mockClear()

      mounted.rerender(
        <>
          <RecordLockingWidget context={pageContext} data={{}} />
          <RecordLockingWidget context={formContext} data={{}} />
        </>,
      )
      await waitFor(() => expect(getRecordLockFormState(formContext.formId)?.lock?.token).toBe('token-1'))
      expect(mockedApiCall.mock.calls.some(([url]) => url === '/api/record_locks/release')).toBe(false)

      // First save
      let firstBefore: unknown
      await act(async () => {
        firstBefore = await recordLockWidget.eventHandlers!.onBeforeSave!({ title: 'First' }, formContext)
      })
      expect(firstBefore).toMatchObject({ ok: true })
      currentBaseline = 'log-2'
      lockSeq = 2
      await act(async () => {
        await recordLockWidget.eventHandlers!.onAfterSave!({ title: 'First' }, formContext)
      })
      expect(getRecordLockFormState(formContext.formId)?.latestActionLogId).toBe('log-2')

      // Consecutive second save
      let secondBefore: unknown
      await act(async () => {
        secondBefore = await recordLockWidget.eventHandlers!.onBeforeSave!({ title: 'Second' }, formContext)
      })
      expect(secondBefore).toMatchObject({
        ok: true,
        requestHeaders: expect.objectContaining({ 'x-om-record-lock-base-log-id': 'log-2' }),
      })
      currentBaseline = 'log-3'
      lockSeq = 3
      await act(async () => {
        await recordLockWidget.eventHandlers!.onAfterSave!({ title: 'Second' }, formContext)
      })
      expect(getRecordLockFormState(formContext.formId)?.latestActionLogId).toBe('log-3')
    } finally {
      mounted.unmount()
      clearRecordLockFormState(pageFormId)
      clearRecordLockFormState(formContext.formId)
    }
  })
})

describe('record-lock graceful degradation on 404 record_not_found', () => {
  const unmappedContext = {
    formId: 'record-lock:example.todo:todo-1',
    resourceKind: 'example.todo',
    resourceId: 'todo-1',
  }

  beforeEach(() => {
    clearRecordLockFormState(unmappedContext.formId)
    mockedApiCall.mockReset()
    jest.mocked(flash).mockReset()
  })

  afterEach(() => {
    cleanup()
    clearRecordLockFormState(unmappedContext.formId)
  })

  test('does not flash on mount acquire 404 and allows CrudForm save/afterSave to proceed', async () => {
    mockedApiCall.mockImplementation(async (url) => {
      if (url === '/api/record_locks/acquire' || url === '/api/record_locks/validate') {
        return buildApiResult({ error: 'Record not found', code: 'record_not_found', lock: null }, 404)
      }
      return buildApiResult({ ok: true })
    })

    render(<RecordLockingWidget context={unmappedContext} data={{}} />)
    await waitFor(() => expect(mockedApiCall).toHaveBeenCalledWith('/api/record_locks/acquire', expect.anything()))
    expect(flash).not.toHaveBeenCalled()
    expect(getRecordLockFormState(unmappedContext.formId)?.lock).toBeNull()

    const beforeSave = await recordLockWidget.eventHandlers!.onBeforeSave!({}, unmappedContext)
    expect(beforeSave).toEqual({ ok: true })
    expect(getRecordLockFormState(unmappedContext.formId)?.conflict ?? null).toBeNull()

    await act(async () => {
      await expect(recordLockWidget.eventHandlers!.onAfterSave!({}, unmappedContext)).resolves.toBeUndefined()
    })
  })
})
