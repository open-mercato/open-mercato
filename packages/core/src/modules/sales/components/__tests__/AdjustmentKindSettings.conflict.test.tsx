/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  RecordConflictBanner,
  dismissRecordConflict,
  getRecordConflictForTest,
  showRecordConflict,
} from '@open-mercato/ui/backend/conflicts'
import { AdjustmentKindSettings } from '../AdjustmentKindSettings'

const apiCallMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()
const confirmMock = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    refresh: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    prefetch: jest.fn(),
  }),
  usePathname: () => '/backend/config/sales',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, fn: () => unknown) => fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({
    triggerEvent: jest.fn(async () => ({ ok: true })),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/AppearanceSelector', () => ({
  AppearanceSelector: () => <div data-testid="appearance-selector" />,
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  renderDictionaryColor: () => null,
  renderDictionaryIcon: () => null,
}))

function makeConflictResponse(currentUpdatedAt: string): Response {
  const payload = JSON.stringify({
    error: 'This record was modified by someone else. Refresh and try again.',
    code: OPTIMISTIC_LOCK_CONFLICT_CODE,
    currentUpdatedAt,
    expectedUpdatedAt: '2026-12-31T10:00:00.000Z',
  })
  return {
    ok: false,
    status: 409,
    headers: { get: () => 'application/json' },
    text: async () => payload,
    json: async () => JSON.parse(payload),
    clone() {
      return this
    },
  } as unknown as Response
}

describe('AdjustmentKindSettings optimistic-lock conflict lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    dismissRecordConflict()
    confirmMock.mockResolvedValue(true)
  })

  afterEach(() => {
    dismissRecordConflict()
  })

  it('surfaces the conflict banner on stale 409 and clears it on refresh and on successful retry save', async () => {
    const staleEntry = {
      id: 'kind-1',
      value: 'discount',
      label: 'Discount',
      color: '#112233',
      icon: null,
      createdAt: '2026-12-31T09:00:00.000Z',
      updatedAt: '2026-12-31T10:00:00.000Z',
    }
    const freshEntry = {
      ...staleEntry,
      updatedAt: '2026-12-31T10:05:00.000Z',
    }

    readApiResultOrThrowMock
      .mockResolvedValueOnce({ items: [staleEntry] })
      .mockResolvedValueOnce({ items: [freshEntry] })
      .mockResolvedValueOnce({ items: [{ ...freshEntry, label: 'Discount Updated', updatedAt: '2026-12-31T10:06:00.000Z' }] })

    apiCallMock
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        response: makeConflictResponse(freshEntry.updatedAt),
        result: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        response: { ok: true, status: 200 },
        result: { id: staleEntry.id },
      })

    renderWithProviders(
      <>
        <RecordConflictBanner />
        <AdjustmentKindSettings />
      </>,
    )

    const rowLabel = await screen.findByText('Discount')
    fireEvent.click(rowLabel)

    const labelInput = await screen.findByLabelText('Label')
    fireEvent.change(labelInput, { target: { value: 'Discount Stale' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(getRecordConflictForTest()).not.toBeNull())
    expect(screen.getByTestId('record-conflict-banner')).toBeInTheDocument()
    // Dialog remains open with the user's draft intact after 409
    expect(screen.getByLabelText('Label')).toHaveValue('Discount Stale')

    // Close dialog and refresh the table
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(getRecordConflictForTest()).toBeNull())

    // Simulate a conflict banner still present when a fresh retry save succeeds (200)
    act(() => {
      showRecordConflict({ message: 'Stale conflict from earlier attempt' })
    })
    expect(getRecordConflictForTest()).not.toBeNull()

    fireEvent.click(await screen.findByText('Discount'))
    fireEvent.change(await screen.findByLabelText('Label'), { target: { value: 'Discount Updated' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(getRecordConflictForTest()).toBeNull())
    expect(screen.queryByTestId('record-conflict-banner')).not.toBeInTheDocument()
  })

  it('clears any active conflict banner after a successful delete and on unmount', async () => {
    const entry = {
      id: 'kind-2',
      value: 'surcharge',
      label: 'Surcharge',
      color: null,
      icon: null,
      createdAt: '2026-12-31T09:00:00.000Z',
      updatedAt: '2026-12-31T10:00:00.000Z',
    }
    readApiResultOrThrowMock
      .mockResolvedValueOnce({ items: [entry] })
      .mockResolvedValueOnce({ items: [] })

    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      response: { ok: true, status: 200 },
      result: { ok: true },
    })

    const { unmount } = renderWithProviders(
      <>
        <RecordConflictBanner />
        <AdjustmentKindSettings />
      </>,
    )

    await screen.findByText('Surcharge')
    act(() => {
      showRecordConflict({ message: 'Active conflict before delete' })
    })
    expect(getRecordConflictForTest()).not.toBeNull()

    const actionsTrigger = screen.getByRole('button', { name: /actions|open menu|more/i })
    fireEvent.click(actionsTrigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith(
      '/api/sales/adjustment-kinds',
      expect.objectContaining({ method: 'DELETE' }),
    ))
    await waitFor(() => expect(getRecordConflictForTest()).toBeNull())

    act(() => {
      showRecordConflict({ message: 'Active conflict before unmount' })
    })
    expect(getRecordConflictForTest()).not.toBeNull()
    unmount()
    expect(getRecordConflictForTest()).toBeNull()
  })
})
