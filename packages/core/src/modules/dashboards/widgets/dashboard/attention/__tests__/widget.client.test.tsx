/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import AttentionWidget from '../widget.client'

const mockApiCall = jest.fn()
const mockTriggerEvent = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApiCall(...args) }))
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerEvent }),
}))
jest.mock('@open-mercato/ui/backend/detail', () => jest.requireActual('@open-mercato/ui/backend/detail/ErrorMessage'))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

it.each([null, '2026-12-01T10:00:00.000Z'])('keeps guard and version headers local to the attention write (version %s)', async (updatedAt) => {
  const item = { id: 'sales.orders.unpaid', severity: 'high', count: 2, labelKey: 'unpaid', labelFallback: 'Unpaid', href: '/backend/sales/orders', updatedAt }
  mockApiCall.mockReset()
    .mockResolvedValueOnce({ ok: true, result: { items: [item], hiddenCount: 0 } })
    .mockResolvedValueOnce({ ok: true, result: { ok: true } })
  mockTriggerEvent.mockResolvedValue({ ok: true, requestHeaders: { 'x-om-ext-guard-id': 'guard' } })
  renderWithProviders(
    <AttentionWidget mode="view" layout={{ id: 'attention', widgetId: 'dashboards.attention', order: 0 }}
      settings={{}} context={{ userId: 'user-1' }} onSettingsChange={jest.fn()} refreshToken={0} />,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Snooze 1 day' }))
  await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
    '/api/dashboards/attention/state',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        'x-om-ext-guard-id': 'guard',
        [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      }),
    }),
    { inheritScopedHeaders: false },
  ))
})
