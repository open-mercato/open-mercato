/** @jest-environment jsdom */

import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { NotificationRendererProps } from '@open-mercato/shared/modules/notifications/types'
import { CheckoutTransactionCompletedRenderer } from '../CheckoutTransactionCompletedRenderer'

const push = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}))

function buildNotification(
  overrides: Partial<NotificationRendererProps['notification']> = {},
): NotificationRendererProps['notification'] {
  return {
    id: 'notif-1',
    type: 'checkout.transaction.completed',
    title: 'Payment completed',
    body: 'Anna Test paid 15.50 USD.',
    titleKey: 'checkout.notifications.transaction.completed.title',
    bodyKey: 'checkout.notifications.transaction.completed.body',
    titleVariables: null,
    bodyVariables: { customerName: 'Anna Test', amount: '15.50', currency: 'USD' },
    icon: 'check-circle',
    severity: 'success',
    status: 'unread',
    sourceModule: 'checkout',
    sourceEntityType: 'checkout:checkout_transaction',
    sourceEntityId: 'txn-1',
    linkHref: '/backend/checkout/transactions/txn-1',
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

describe('CheckoutTransactionCompletedRenderer', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders the localized notification body with payer name and formatted amount', () => {
    const { getByText } = renderWithProviders(
      <CheckoutTransactionCompletedRenderer
        notification={buildNotification()}
        onAction={jest.fn(async () => ({}))}
        onDismiss={jest.fn(async () => undefined)}
        actions={[]}
      />,
      { locale: 'en', dict: {} },
    )

    expect(getByText('Payment completed')).toBeTruthy()
    expect(getByText('Anna Test paid 15.50 USD.')).toBeTruthy()
  })

  it('falls back to amount and currency when notification body is absent', () => {
    const { getByText } = renderWithProviders(
      <CheckoutTransactionCompletedRenderer
        notification={buildNotification({
          body: null,
          bodyKey: null,
          bodyVariables: { amount: '49.99', currency: 'USD' },
        })}
        onAction={jest.fn(async () => ({}))}
        onDismiss={jest.fn(async () => undefined)}
        actions={[]}
      />,
      { locale: 'en', dict: {} },
    )

    expect(getByText('49.99 USD')).toBeTruthy()
  })

  it('replaces an unresolved legacy {customerName} placeholder with the anonymous localized copy', () => {
    const { getByText, queryByText } = renderWithProviders(
      <CheckoutTransactionCompletedRenderer
        notification={buildNotification({
          body: '{customerName} paid 15.50 USD.',
          bodyVariables: { amount: '15.50', currency: 'USD' },
        })}
        onAction={jest.fn(async () => ({}))}
        onDismiss={jest.fn(async () => undefined)}
        actions={[]}
      />,
      {
        locale: 'en',
        dict: {
          'checkout.notifications.transaction.completed.bodyAnonymous': 'A customer paid {amount} {currency}.',
        },
      },
    )

    expect(getByText('A customer paid 15.50 USD.')).toBeTruthy()
    expect(queryByText(/\{customerName\}/)).toBeNull()
  })
})
