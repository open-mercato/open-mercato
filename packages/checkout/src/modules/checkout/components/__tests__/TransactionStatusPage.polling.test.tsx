/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'

const mockReadApiResultOrThrow = jest.fn()

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})

jest.mock('next/navigation', () => ({
  useParams: () => ({}),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({
  MarkdownContent: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
}))

import { TransactionStatusPage } from '../TransactionStatusPage'

type Deferred = {
  url: string
  signal: AbortSignal | undefined
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

let pending: Deferred[] = []

function statusUrl(transactionId: string) {
  return `/api/checkout/pay/pay-link/status/${transactionId}`
}

async function settle(index: number, outcome: { status: string } | Error) {
  await act(async () => {
    const request = pending[index]
    if (outcome instanceof Error) request.reject(outcome)
    else request.resolve(outcome)
    await Promise.resolve()
  })
}

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms)
    await Promise.resolve()
  })
}

function heading() {
  return screen.getByRole('heading', { level: 1 })
}

describe('TransactionStatusPage polling', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    pending = []
    mockReadApiResultOrThrow.mockReset()
    mockReadApiResultOrThrow.mockImplementation((url: string, init?: RequestInit) =>
      new Promise((resolve, reject) => {
        pending.push({ url, signal: init?.signal ?? undefined, resolve, reject })
      }),
    )
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('keeps at most one status read in flight while a read is slower than the poll interval', async () => {
    render(<TransactionStatusPage variant="success" slug="pay-link" transactionId="tx-1" />)

    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
    await advance(10_000)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)

    await settle(0, { status: 'processing' })
    expect(heading()).toHaveTextContent('Payment processing')
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)

    await advance(3_000)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2)
    await advance(10_000)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2)

    await settle(1, { status: 'completed' })
    expect(heading()).toHaveTextContent('Payment completed')
  })

  it.each(['completed', 'failed', 'cancelled', 'expired'])(
    'stops polling once the transaction reaches the terminal %s status',
    async (status) => {
      render(<TransactionStatusPage variant="success" slug="pay-link" transactionId="tx-1" />)

      await settle(0, { status })
      await advance(60_000)

      expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
      expect(heading()).not.toHaveTextContent('Payment processing')
    },
  )

  it('keeps polling after a transient error and recovers the final status', async () => {
    render(<TransactionStatusPage variant="success" slug="pay-link" transactionId="tx-1" />)

    await settle(0, new Error('network down'))
    expect(screen.getByText(/Current status:/)).toBeInTheDocument()
    await advance(3_000)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2)

    await settle(1, { status: 'completed' })
    expect(heading()).toHaveTextContent('Payment completed')
    await advance(60_000)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('ignores a late response for a transaction the page no longer shows', async () => {
    const { rerender } = render(
      <TransactionStatusPage variant="success" slug="pay-link" transactionId="tx-1" />,
    )

    rerender(<TransactionStatusPage variant="success" slug="pay-link" transactionId="tx-2" />)
    expect(pending[0].signal?.aborted).toBe(true)
    expect(pending[1].url).toBe(statusUrl('tx-2'))

    await settle(0, { status: 'completed' })
    expect(heading()).toHaveTextContent('Payment processing')

    await settle(1, { status: 'failed' })
    expect(heading()).toHaveTextContent('Payment failed')
    await advance(60_000)
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('stops polling after the page unmounts', async () => {
    const { unmount } = render(
      <TransactionStatusPage variant="success" slug="pay-link" transactionId="tx-1" />,
    )

    await settle(0, { status: 'processing' })
    unmount()
    await advance(60_000)

    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1)
  })
})
