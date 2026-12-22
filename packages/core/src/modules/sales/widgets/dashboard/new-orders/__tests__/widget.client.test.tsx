/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.ComponentProps<'a'>) => <a {...props}>{children}</a>,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string, params?: Record<string, string>) =>
    (fallback ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => params?.[name] ?? `{${name}}`)
  return { useT: () => translate, useLocale: () => 'en' }
})

import SalesNewOrdersWidget from '../widget.client'
import { DEFAULT_SETTINGS } from '../config'

describe('new-orders dashboard widget', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    Object.defineProperty(window.navigator, 'language', { configurable: true, value: 'en-US' })
  })

  it('labels a recurring order amount with its billing interval', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: 'order-1', orderNumber: 'SO-1', grossAmount: '99.00', currency: 'USD', createdAt: '2026-12-10T10:00:00.000Z', recurrenceFrequency: 'monthly' },
          { id: 'order-2', orderNumber: 'SO-2', grossAmount: '50.00', currency: 'USD', createdAt: '2026-12-10T10:00:00.000Z', recurrenceFrequency: null },
        ],
      },
    })

    render(
      <SalesNewOrdersWidget
        mode="view"
        layout={{ id: 'layout-1', widgetId: 'sales.dashboard.newOrders', order: 0 }}
        settings={DEFAULT_SETTINGS}
        context={{ userId: 'user-1' }}
        onSettingsChange={jest.fn()}
        refreshToken={0}
      />,
    )

    expect(await screen.findByTestId('sales-new-orders-amount-order-1')).toHaveTextContent('$99.00 (per month)')
    expect(screen.getByTestId('sales-new-orders-amount-order-2')).toHaveTextContent(/^\$50\.00$/)
  })
})
