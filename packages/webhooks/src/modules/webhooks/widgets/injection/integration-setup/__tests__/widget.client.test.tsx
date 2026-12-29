/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import english from '../../../../i18n/en.json'

const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockSurfaceRecordConflict = jest.fn(() => false)
let mockScopeVersion = 1
let mockCanManage = true

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))
jest.mock('../../../../backend/webhooks/useWebhookFeatureAccess', () => ({
  useWebhookFeatureAccess: () => ({
    isLoading: false,
    granted: mockCanManage ? ['webhooks.view', 'webhooks.manage'] : ['webhooks.view'],
    canView: true,
    canManage: mockCanManage,
    canSecrets: false,
    canTest: false,
  }),
}))

import IntegrationSetupWidget from '../widget.client'

describe('IntegrationSetupWidget hardening (WHK-19)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockScopeVersion = 1
    mockCanManage = true
    mockSurfaceRecordConflict.mockReturnValue(false)
  })

  it('sends buildUpsertOptimisticLockHeader on credentials PUT and routes 409 through surfaceRecordConflict', async () => {
    const updatedAt = '2026-06-01T12:00:00.000Z'
    mockApiCall
      .mockResolvedValueOnce({ ok: true, result: { items: [], total: 0 } })
      .mockResolvedValueOnce({ ok: true, result: { credentials: { notifyOnFailedDelivery: false }, updatedAt } })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        result: { code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-06-01T12:05:00.000Z', expectedUpdatedAt: updatedAt },
      })
      .mockResolvedValueOnce({ ok: true, result: { items: [], total: 0 } })
      .mockResolvedValueOnce({ ok: true, result: { credentials: { notifyOnFailedDelivery: true }, updatedAt: '2026-06-01T12:05:00.000Z' } })
    mockSurfaceRecordConflict.mockReturnValueOnce(true)

    render(
      <I18nProvider locale="en" dict={english}>
        <IntegrationSetupWidget context={{ state: { isEnabled: true } }} />
      </I18nProvider>,
    )

    const toggle = await screen.findByRole('switch')
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith(
        '/api/integrations/webhook_custom/credentials',
        expect.objectContaining({
          method: 'PUT',
          headers: expect.objectContaining({
            [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt,
          }),
        }),
        { fallback: null },
      )
    })
    expect(mockSurfaceRecordConflict).toHaveBeenCalledWith(
      expect.objectContaining({ status: 409 }),
      expect.any(Function),
    )
  })

  it('uses the entire refreshed snapshot when another editor saves between PUT and GET', async () => {
    const updatedAt = '2026-06-01T12:05:00.000Z'
    const latest = { credentials: { notifyOnFailedDelivery: false, otherSetting: 'new' }, updatedAt }
    mockApiCall
      .mockResolvedValueOnce({ ok: true, result: { items: [], total: 0 } })
      .mockResolvedValueOnce({ ok: true, result: { credentials: { otherSetting: 'old' }, updatedAt: null } })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, result: latest })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, result: latest })

    render(
      <I18nProvider locale="en" dict={english}>
        <IntegrationSetupWidget context={{ state: { isEnabled: true } }} />
      </I18nProvider>,
    )

    const toggle = await screen.findByRole('switch')
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false))
    fireEvent.click(toggle)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false))
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(toggle)
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(6))
    const secondSave = mockApiCall.mock.calls[4][1]
    expect(secondSave.method).toBe('PUT')
    expect(secondSave.headers[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(updatedAt)
    expect(JSON.parse(secondSave.body)).toEqual({ credentials: { notifyOnFailedDelivery: true, otherSetting: 'new' } })
  })

  it('hides create and edit actions when user lacks webhooks.manage', async () => {
    mockCanManage = false
    mockApiCall
      .mockResolvedValueOnce({
        ok: true,
        result: {
          items: [{ id: 'w-1', name: 'Readonly Hook', url: 'about:blank', isActive: true, subscribedEvents: ['a.b'] }],
          total: 1,
        },
      })
      .mockResolvedValueOnce({ ok: true, result: { credentials: {}, updatedAt: null } })

    render(
      <I18nProvider locale="en" dict={english}>
        <IntegrationSetupWidget context={{ state: { isEnabled: true } }} />
      </I18nProvider>,
    )

    expect(await screen.findByText('Readonly Hook')).toBeTruthy()
    expect(screen.queryByRole('link', { name: /create webhook/i })).toBeNull()
    expect(screen.queryByRole('link', { name: /edit webhook/i })).toBeNull()
  })

  it('reloads data when organization scope version changes', async () => {
    mockApiCall
      .mockResolvedValueOnce({ ok: true, result: { items: [], total: 0 } })
      .mockResolvedValueOnce({ ok: true, result: { credentials: {}, updatedAt: null } })
      .mockResolvedValueOnce({ ok: true, result: { items: [], total: 0 } })
      .mockResolvedValueOnce({ ok: true, result: { credentials: {}, updatedAt: null } })

    const { rerender } = render(
      <I18nProvider locale="en" dict={english}>
        <IntegrationSetupWidget context={{ state: { isEnabled: true } }} />
      </I18nProvider>,
    )

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(2))

    mockScopeVersion = 2
    rerender(
      <I18nProvider locale="en" dict={english}>
        <IntegrationSetupWidget context={{ state: { isEnabled: true } }} />
      </I18nProvider>,
    )

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(4))
  })
})
