/** @jest-environment jsdom */
import * as React from 'react'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { BACKEND_MUTATION_ERROR_EVENT, dispatchBackendMutationError } from '@open-mercato/ui/backend/injection/mutationEvents'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import RecordLockingWidget from '../widgets/injection/record-locking/widget.client'
import recordLockWidget from '../widgets/injection/record-locking/widget'
import customersPl from '@open-mercato/core/modules/customers/i18n/pl.json'
import {
  clearRecordLockFormState,
  getRecordLockFormState,
  setRecordLockFormState,
  type RecordLockUiConflict,
  type RecordLockUiView,
} from '../lib/clientLockStore'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: Record<string, string>, operation: () => Promise<unknown>) => operation(),
}))

const mockTriggerEvent = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerEvent }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('next/navigation', () => ({ useSearchParams: () => null }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/i18n/context')>('@open-mercato/shared/lib/i18n/context')
  const fallbackTranslate = (key: string, fallback?: string) => key === 'audit_logs.actions.details.before' ? 'Before' : fallback ?? key
  return { ...actual, useT: () => actual.useOptionalT() ?? fallbackTranslate }
})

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

  test('shows the base, incoming, and submitted values with a readable field label', async () => {
    await mountOwnedRecord()
    const conflict = {
      id: 'a0000000-0000-4000-8000-000000000001',
      resourceKind: context.resourceKind,
      resourceId: context.resourceId,
      changes: [{
        field: 'snapshot.profile.firstName',
        displayValue: 'Original Name',
        incomingValue: 'Incoming Name',
        mineValue: 'My Name',
      }],
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(BACKEND_MUTATION_ERROR_EVENT, {
        detail: { contextId: context.formId, error: { code: 'record_lock_conflict', conflict } },
      }))
    })

    const dialog = within(screen.getByRole('dialog', { name: 'Conflict detected' }))
    expect(dialog.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
      'audit_logs.actions.details.field', 'Before', 'Incoming', 'Your value',
    ])
    expect(dialog.getByText('Snapshot / Profile / First Name')).toBeTruthy()
    expect(dialog.getByText('Original Name')).toBeTruthy()
    expect(dialog.getByText('Incoming Name')).toBeTruthy()
    expect(dialog.getByText('My Name')).toBeTruthy()
  })

  test.each(['customers.deal', 'customers.person'])('renders Polish field labels for %s conflicts', async (resourceKind) => {
    const crmContext = { ...context, resourceKind }
    mockedApiCall.mockImplementation(async () => buildApiResult({
      ok: true, acquired: true, lock: { ...lock, resourceKind }, latestActionLogId: 'log-1', currentUserId: 'user-1', heartbeatSeconds: 30,
    }))
    render(
      <I18nProvider locale="pl" dict={customersPl}>
        <RecordLockingWidget context={crmContext} data={{}} />
      </I18nProvider>,
    )
    await waitFor(() => expect(getRecordLockFormState(context.formId)?.lock?.token).toBe('token-1'))
    const field = resourceKind === 'customers.deal' ? 'snapshot.deal.title' : 'snapshot.profile.firstName'
    const label = resourceKind === 'customers.deal' ? 'Tytuł' : customersPl['customers.people.createDialog.firstName']
    await act(async () => {
      window.dispatchEvent(new CustomEvent(BACKEND_MUTATION_ERROR_EVENT, {
        detail: {
          contextId: context.formId,
          error: {
            code: 'record_lock_conflict',
            conflict: {
              id: 'a0000000-0000-4000-8000-000000000001', resourceKind, resourceId: context.resourceId,
              changes: [{ field, displayValue: 'Original', incomingValue: 'Incoming', mineValue: 'Mine' }],
            },
          },
        },
      }))
    })
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(label)).toBeTruthy()
    expect(dialog.getByText('Original')).toBeTruthy()
    expect(dialog.getByText('Mine')).toBeTruthy()
  })

  test('retains the unresolved dialog when the same screen remounts its widget', async () => {
    const mounted = await mountOwnedRecord()
    const conflict = {
      id: 'a0000000-0000-4000-8000-000000000001',
      resourceKind: context.resourceKind,
      resourceId: context.resourceId,
      changes: [],
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(BACKEND_MUTATION_ERROR_EVENT, {
        detail: { contextId: context.formId, error: { code: 'record_lock_conflict', conflict } },
      }))
    })
    expect(await screen.findByRole('dialog', { name: 'Conflict detected' })).toBeTruthy()

    mockedApiCall.mockClear()
    mounted.unmount()
    expect(getRecordLockFormState(context.formId)?.conflict?.id).toBe(conflict.id)
    expect(mockedApiCall.mock.calls.some(([url]) => url === '/api/record_locks/release')).toBe(false)

    render(<RecordLockingWidget context={context} data={{}} />)
    const dialog = within(await screen.findByRole('dialog', { name: 'Conflict detected' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Keep editing' }))
    expect(screen.queryByRole('dialog', { name: 'Conflict detected' })).toBeNull()
  })

  test('uses the active locale for blocked saves and summarizes localized sales snapshots', async () => {
    mockedApiCall.mockResolvedValue(buildApiResult({ ok: true, acquired: true, lock, latestActionLogId: 'log-1' }))
    const dict = {
      'record_locks.conflict.title': 'Wykryto konflikt',
      'sales.documents.items.title': 'Pozycje',
      'sales.documents.history.fields.quantity': 'Ilość',
      'sales.documents.history.fields.grandTotalGross': 'Łączna kwota brutto',
    }
    render(
      <I18nProvider locale="pl" dict={dict}>
        <RecordLockingWidget context={context} data={{}} />
      </I18nProvider>,
    )
    const conflict = {
      id: 'a0000000-0000-4000-8000-000000000001',
      resourceKind: context.resourceKind,
      resourceId: context.resourceId,
      changes: [
        {
          field: 'lines',
          displayValue: [],
          incomingValue: [{ id: 'private-storage-id', name: 'Karta A', quantity: 2 }],
          mineValue: [{ name: 'Karta B', quantity: 1 }],
        },
        {
          field: 'order.totalsSnapshot.grandTotalGrossAmountExact',
          displayValue: '0',
          incomingValue: '50',
          mineValue: '70',
        },
      ],
    }
    await act(async () => {
      window.dispatchEvent(new CustomEvent(BACKEND_MUTATION_ERROR_EVENT, {
        detail: { contextId: context.formId, error: { code: 'record_lock_conflict', conflict } },
      }))
    })

    const dialog = within(await screen.findByRole('dialog', { name: 'Wykryto konflikt' }))
    expect(dialog.getByText('Pozycje')).toBeTruthy()
    expect(dialog.getByText('Łączna kwota brutto')).toBeTruthy()
    expect(dialog.getByText('Karta A (Ilość: 2)')).toBeTruthy()
    expect(dialog.getByText('Karta B (Ilość: 1)')).toBeTruthy()
    expect(dialog.queryByText(/private-storage-id/)).toBeNull()
    await expect(recordLockWidget.eventHandlers?.onBeforeSave?.({}, context)).resolves.toMatchObject({
      ok: false,
      message: 'Wykryto konflikt',
      details: { code: 'record_lock_conflict' },
    })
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
})

describe('record-lock conflict retries', () => {
  const sourceId = 'header-stage-change'
  const conflict: RecordLockUiConflict = {
    id: '445cec8a-ce95-48a6-9dda-6736ef05e09e',
    resourceKind: context.resourceKind,
    resourceId: context.resourceId,
    baseActionLogId: 'log-1',
    incomingActionLogId: 'log-2',
    allowIncomingOverride: true,
    canOverrideIncoming: true,
    resolutionOptions: ['accept_mine'],
    changes: [],
  }

  afterEach(() => {
    cleanup()
    clearRecordLockFormState(context.formId)
    clearRecordLockFormState(sourceId)
    mockTriggerEvent.mockReset()
    mockedApiCall.mockReset()
  })

  test.each([true, false])('retries the blocked write with a details form mounted = %s', async (formMounted) => {
    const submitDetails = jest.fn((event: React.FormEvent) => event.preventDefault())
    const saveStage = jest.fn(async () => 'saved')
    const onSuccess = jest.fn()
    const validate = jest.fn()
      .mockReturnValueOnce(buildApiResult({ ok: false, conflict, lock: { ...lock, token: null } }, 409))
      .mockReturnValueOnce(buildApiResult({ ok: true, latestActionLogId: 'log-2', lock: { ...lock, token: null } }))
    mockedApiCall.mockImplementation(async (url, options) => {
      if (url === '/api/record_locks/validate') return validate(JSON.parse(String(options?.body)))
      return buildApiResult({ ok: true, acquired: true, lock, latestActionLogId: 'log-1' })
    })
    mockTriggerEvent.mockImplementation(async (event, payload, eventContext) => {
      if (event === 'onBeforeSave') return recordLockWidget.eventHandlers?.onBeforeSave?.(payload, eventContext)
      await recordLockWidget.eventHandlers?.onAfterSave?.(payload, eventContext)
      return { ok: true }
    })
    render(
      <>
        {formMounted ? <form id={context.formId} onSubmit={submitDetails} /> : null}
        <RecordLockingWidget context={context} data={{}} />
      </>,
    )
    await waitFor(() => expect(getRecordLockFormState(context.formId)?.lock?.token).toBe(lock.token))
    const mutationFormId = formMounted ? context.formId : sourceId
    const { result } = renderHook(() => useGuardedMutation({ contextId: mutationFormId }))
    const mutationPayload = { id: context.resourceId, pipelineStageId: 'stage-2' }

    await act(async () => {
      await expect(result.current.runMutation({
        operation: saveStage,
        context: { ...context, formId: mutationFormId },
        mutationPayload,
        onSuccess,
      })).rejects.toThrow('Record conflict detected')
    })

    fireEvent.click(await screen.findByRole('button', { name: 'Keep my changes' }))
    await waitFor(() => expect(saveStage).toHaveBeenCalledTimes(1))
    expect(submitDetails).not.toHaveBeenCalled()
    expect(validate).toHaveBeenLastCalledWith(expect.objectContaining({
      token: lock.token,
      conflictId: conflict.id,
      resolution: 'accept_mine',
      mutationPayload,
    }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(getRecordLockFormState(mutationFormId)?.conflict ?? null).toBeNull()
  })

  test('retries the form when the form itself reports the conflict', async () => {
    await mountOwnedRecord()
    const submitDetails = jest.fn((event: React.FormEvent) => event.preventDefault())
    render(<form id={context.formId} onSubmit={submitDetails} />)
    await act(async () => {
      dispatchBackendMutationError({
        formId: context.formId,
        error: { code: 'record_lock_conflict', conflict },
      })
    })

    fireEvent.click(await screen.findByRole('button', { name: 'Keep my changes' }))

    await waitFor(() => expect(submitDetails).toHaveBeenCalledTimes(1))
    expect(getRecordLockFormState(context.formId)?.pendingResolution).toBe('accept_mine')
  })
})

describe('record-lock validate outage while the widget is mounted', () => {
  beforeEach(() => {
    clearRecordLockFormState(context.formId)
    mockedApiCall.mockReset()
  })

  afterEach(() => {
    cleanup()
    clearRecordLockFormState(context.formId)
  })

  test('returns a translated message and keeps the conflict dialog closed', async () => {
    await mountOwnedRecord()
    mockedApiCall.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const result = await recordLockWidget.eventHandlers!.onBeforeSave!({}, context)

    expect(result).toEqual({
      ok: false,
      message: 'Lock validation is temporarily unavailable. Try saving again in a moment.',
      details: { code: 'record_lock_validation_unavailable' },
    })
    await act(async () => {
      window.dispatchEvent(new CustomEvent(BACKEND_MUTATION_ERROR_EVENT, {
        detail: { contextId: context.formId, error: result.details },
      }))
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(getRecordLockFormState(context.formId)?.conflict ?? null).toBeNull()
  })

  test('keeps the provider translation after a second widget unmounts during a guarded save flow', async () => {
    const otherContext = { ...context, formId: 'record-lock:sales.quote:quote-2', resourceId: 'quote-2' }
    const translatedMessage = 'Sprawdzanie blokady jest tymczasowo niedostępne.'
    const dict = { 'record_locks.errors.validation_unavailable': translatedMessage }
    const save = jest.fn(async () => 'saved')
    mockedApiCall.mockImplementation(async (url, options) => {
      if (url === '/api/record_locks/validate') return buildApiResult({}, 503)
      const resourceId = JSON.parse(String(options?.body ?? '{}')).resourceId
      return buildApiResult({ ok: true, acquired: true, lock: { ...lock, resourceId }, latestActionLogId: 'log-1' })
    })
    mockTriggerEvent.mockImplementation(async (event, payload, eventContext) => {
      if (event === 'onBeforeSave') return recordLockWidget.eventHandlers?.onBeforeSave?.(payload, eventContext)
      return { ok: true }
    })

    const renderWidgets = (showSecondWidget: boolean) => (
      <I18nProvider locale="pl" dict={dict}>
        <RecordLockingWidget context={context} data={{}} />
        {showSecondWidget && <RecordLockingWidget context={otherContext} data={{}} />}
      </I18nProvider>
    )

    try {
      const mounted = render(renderWidgets(true))
      await waitFor(() => {
        expect(getRecordLockFormState(context.formId)?.lock?.token).toBe(lock.token)
        expect(getRecordLockFormState(otherContext.formId)?.lock?.token).toBe(lock.token)
      })
      mounted.rerender(renderWidgets(false))

      const { result } = renderHook(() => useGuardedMutation({ contextId: context.formId }))
      await act(async () => {
        await expect(result.current.runMutation({
          operation: save,
          context,
          mutationPayload: { id: context.resourceId },
        })).rejects.toThrow(translatedMessage)
      })
      expect(save).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      clearRecordLockFormState(otherContext.formId)
      mockTriggerEvent.mockReset()
    }
  })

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

  test('clears stale lock and conflict fields on acquire and validate 404 record_not_found', async () => {
    const staleConflict = {
      id: '90000000-0000-4000-8000-000000000001',
      resourceKind: unmappedContext.resourceKind,
      resourceId: unmappedContext.resourceId,
      baseActionLogId: null,
      incomingActionLogId: null,
      allowIncomingOverride: true,
      canOverrideIncoming: true,
      resolutionOptions: ['accept_mine' as const],
      changes: [],
    }
    mockedApiCall.mockResolvedValue(buildApiResult({ error: 'Record not found', code: 'record_not_found', lock: null }, 404))

    setRecordLockFormState(unmappedContext.formId, {
      formId: unmappedContext.formId,
      resourceKind: unmappedContext.resourceKind,
      resourceId: unmappedContext.resourceId,
      acquired: false,
      lock: null,
      allowForceUnlock: true,
      conflict: staleConflict,
      pendingConflictId: staleConflict.id,
      pendingResolution: 'accept_mine',
      pendingResolutionArmed: true,
    })

    const mounted = render(<RecordLockingWidget context={unmappedContext} data={{}} />)
    await waitFor(() => expect(getRecordLockFormState(unmappedContext.formId)?.conflict).toBeNull())
    expect(getRecordLockFormState(unmappedContext.formId)).toMatchObject({
      acquired: false,
      lock: null,
      conflict: null,
      pendingConflictId: null,
      pendingResolution: 'normal',
      pendingResolutionArmed: false,
      allowForceUnlock: false,
    })
    mounted.unmount()

    setRecordLockFormState(unmappedContext.formId, {
      formId: unmappedContext.formId,
      resourceKind: unmappedContext.resourceKind,
      resourceId: unmappedContext.resourceId,
      acquired: true,
      lock: {
        id: 'lock-1',
        resourceKind: unmappedContext.resourceKind,
        resourceId: unmappedContext.resourceId,
        token: 'token-1',
        strategy: 'optimistic',
        status: 'active',
        lockedByIp: null,
        baseActionLogId: null,
        lockedAt: '2026-12-18T10:00:00.000Z',
        lastHeartbeatAt: '2026-12-18T10:00:00.000Z',
        expiresAt: '2026-12-18T10:05:00.000Z',
        participants: [],
        activeParticipantCount: 1,
      },
      allowForceUnlock: true,
      conflict: staleConflict,
      pendingConflictId: staleConflict.id,
      pendingResolution: 'accept_mine',
      pendingResolutionArmed: true,
    })

    const beforeSave = await recordLockWidget.eventHandlers!.onBeforeSave!({}, unmappedContext)
    expect(beforeSave).toEqual({ ok: true })
    expect(getRecordLockFormState(unmappedContext.formId)).toMatchObject({
      acquired: false,
      lock: null,
      conflict: null,
      pendingConflictId: null,
      pendingResolution: 'normal',
      pendingResolutionArmed: false,
      allowForceUnlock: false,
    })
  })
})
