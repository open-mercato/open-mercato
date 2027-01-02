/** @jest-environment jsdom */

import * as fs from 'fs'
import * as path from 'path'
import * as React from 'react'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'

const mockPush = jest.fn()
const mockReadApiResultOrThrow = jest.fn()

jest.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'demo-link', transactionId: 'tx-123' }),
  useRouter: () => ({ push: mockPush }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, vars?: Record<string, string>) => {
    const template = fallback ?? key
    if (!vars) return template
    return Object.entries(vars).reduce(
      (acc, [name, value]) => acc.replace(`{${name}}`, value),
      template,
    )
  },
}))

jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({
  MarkdownContent: ({ body }: { body: string }) => <div data-testid="markdown-body">{body}</div>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

import { TransactionStatusPage } from '../TransactionStatusPage'

const SOURCE_PATH = path.resolve(__dirname, '..', 'TransactionStatusPage.tsx')

describe('TransactionStatusPage', () => {
  beforeEach(() => {
    mockPush.mockReset()
    mockReadApiResultOrThrow.mockReset()
  })

  it('renders completed status with semantic dark-mode-safe card and heading tokens', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({
      status: 'completed',
      link: {
        title: 'Order #42',
        successTitle: 'Płatność zakończona',
      },
    })

    const { container } = render(
      <TransactionStatusPage variant="success" slug="demo-link" transactionId="tx-123" />,
    )

    const heading = await screen.findByRole('heading', { level: 1, name: 'Płatność zakończona' })
    expect(heading.className).toContain('text-card-foreground')

    await waitFor(() => {
      expect(screen.getByText('Current status: Completed')).toBeTruthy()
    })
    expect(screen.getByTestId('markdown-body').textContent).toBe(
      'Your payment for Order #42 has been confirmed.',
    )

    const card = heading.closest('.rounded-xl')
    expect(card).not.toBeNull()
    expect(card?.className).toContain('bg-card/95')
    expect(card?.className).toContain('border-border/70')
    expect(card?.className).toContain('text-card-foreground')
    expect(card?.className).not.toContain('bg-white')

    const statusBadgeCircle = container.querySelector('.rounded-full.border')
    expect(statusBadgeCircle?.className).toContain('bg-status-success-bg')
    expect(statusBadgeCircle?.className).toContain('text-status-success-text')

    fireEvent.click(screen.getByRole('button', { name: 'Back to payment page' }))
    expect(mockPush).toHaveBeenCalledWith('/pay/demo-link')
  })

  it('applies semantic error and warning icon tokens for failed and cancelled statuses', async () => {
    mockReadApiResultOrThrow.mockResolvedValueOnce({ status: 'failed', link: null })

    const { container, unmount } = render(
      <TransactionStatusPage variant="cancel" slug="demo-link" transactionId="tx-failed" />,
    )

    await screen.findByRole('heading', { level: 1, name: 'Payment failed' })
    expect(container.querySelector('.rounded-full.border')?.className).toContain('bg-status-error-bg')
    unmount()

    mockReadApiResultOrThrow.mockResolvedValueOnce({ status: 'cancelled', link: null })
    const cancelledView = render(
      <TransactionStatusPage variant="cancel" slug="demo-link" transactionId="tx-cancelled" />,
    )

    await screen.findByText('Current status: Cancelled')
    expect(cancelledView.container.querySelector('.rounded-full.border')?.className).toContain(
      'bg-status-warning-bg',
    )
  })

  it('does not hardcode light-only card backgrounds or Tailwind palette status colors', () => {
    const source = fs.readFileSync(SOURCE_PATH, 'utf8')

    expect(source).not.toMatch(/\bbg-white\b|\bbg-white\//)
    expect(source).not.toMatch(/\bborder-white\b|\bborder-white\//)
    expect(source).not.toMatch(/\b(?:bg|text|border)-(?:emerald|green|red|amber|blue)-\d+\b/)
  })
})
