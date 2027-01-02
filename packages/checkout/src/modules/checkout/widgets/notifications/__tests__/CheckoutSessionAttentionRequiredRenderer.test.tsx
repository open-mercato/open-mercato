/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import type { NotificationRendererProps } from '@open-mercato/shared/modules/notifications/types'
import { CheckoutSessionAttentionRequiredRenderer } from '../CheckoutSessionAttentionRequiredRenderer'

const mockPush = jest.fn()

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))
jest.mock('@open-mercato/shared/lib/time', () => ({ formatRelativeTime: () => 'just now' }))

function renderNotification(linkHref: string | null = null) {
  const onDismiss = jest.fn().mockResolvedValue(undefined)
  const props: NotificationRendererProps = {
    notification: {
      id: 'notice-1',
      type: 'checkout.session.attentionRequired',
      title: 'Checkout needs attention',
      body: 'An attempt needs attention',
      severity: 'warning',
      status: 'unread',
      createdAt: '2026-12-31T12:00:00.000Z',
      linkHref,
    },
    onAction: jest.fn().mockResolvedValue(undefined),
    onDismiss,
    actions: [],
  }
  render(<CheckoutSessionAttentionRequiredRenderer {...props} />)
  return { onDismiss }
}

describe('CheckoutSessionAttentionRequiredRenderer keyboard controls', () => {
  beforeEach(() => mockPush.mockReset())

  it('preserves the native Enter activation of the nested Dismiss button', () => {
    const { onDismiss } = renderNotification('/backend/sales/orders/order-1')
    const dismiss = screen.getByRole('button', { name: 'Dismiss', exact: true })
    const nativeActivationAllowed = fireEvent.keyDown(dismiss, { key: 'Enter', code: 'Enter' })

    expect(nativeActivationAllowed).toBe(true)
    expect(mockPush).not.toHaveBeenCalled()
    fireEvent.click(dismiss)
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(mockPush).not.toHaveBeenCalled()
  })

  it('still activates the focused notification row with Enter', () => {
    renderNotification('/backend/sales/orders/order-1')
    const row = screen.getByRole('button', { name: /^Checkout needs attention/ })

    expect(fireEvent.keyDown(row, { key: 'Enter', code: 'Enter' })).toBe(false)
    expect(mockPush).toHaveBeenCalledTimes(1)
    expect(mockPush).toHaveBeenCalledWith('/backend/sales/orders/order-1')
  })
})
