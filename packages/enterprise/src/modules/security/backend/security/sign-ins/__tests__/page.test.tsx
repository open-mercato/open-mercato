/**
 * @jest-environment jsdom
 */

import React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import SignInActivityPage from '../page'

let mockSearch = ''
jest.mock('next/navigation.js', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    isLoading,
    error,
    emptyState,
    data,
    refreshButton,
  }: {
    isLoading?: boolean
    error?: React.ReactNode
    emptyState?: React.ReactNode
    data?: unknown[]
    refreshButton?: { onRefresh: () => void }
  }) => (
    <div data-testid="sign-ins-table" data-loading={String(Boolean(isLoading))}>
      {refreshButton ? <button type="button" onClick={refreshButton.onRefresh}>Refresh</button> : null}
      {error}
      {!isLoading && !error && (!data || data.length === 0) ? emptyState : null}
    </div>
  ),
}))
jest.mock('../SignInDetail', () => ({ SignInDetail: () => null }))

const mockCall = apiCall as jest.Mock
const start = Date.parse('2026-12-01T10:00:00Z')
const hours = 3_600_000

function requestedRange() {
  const query = new URL(mockCall.mock.calls.at(-1)[0], 'https://example.test').searchParams
  return [query.get('from'), query.get('to')]
}

describe('SignInActivityPage time window refresh', () => {
  beforeEach(() => {
    mockSearch = ''
    jest.useFakeTimers({ now: start })
    mockCall.mockReset().mockResolvedValue({ ok: true, result: { items: [] } })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it.each([['24h', 24], ['7d', 168], ['30d', 720]] as const)('refreshes the %s preset and keeps a stable window while paging', async (period, length) => {
    mockSearch = `period=${period}&from=2026-01-01T00:00:00Z`
    const { rerender } = renderWithProviders(<SignInActivityPage />)
    await act(async () => {})
    const initial = [new Date(start - length * hours).toISOString(), new Date(start).toISOString()]
    expect(requestedRange()).toEqual(initial)
    const later = start + 12 * hours
    jest.setSystemTime(later)
    mockSearch += '&page=2'
    await act(async () => rerender(<SignInActivityPage />))
    expect(mockCall).toHaveBeenLastCalledWith(expect.stringContaining('page=2'), expect.anything())
    expect(requestedRange()).toEqual(initial)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    expect(requestedRange()).toEqual([new Date(later - length * hours).toISOString(), new Date(later).toISOString()])
  })

  it('retains explicit custom dates on refresh', async () => {
    mockSearch = 'period=custom&from=2026-11-02T00:00:00Z&to=2026-11-06T09:30:00Z'
    renderWithProviders(<SignInActivityPage />)
    await act(async () => {})
    jest.setSystemTime(start + 12 * hours)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    expect(mockCall).toHaveBeenCalledTimes(2)
    expect(requestedRange()).toEqual(['2026-11-02T00:00:00Z', '2026-11-06T09:30:00Z'])
  })
})

describe('SignInActivityPage durable events hint', () => {
  beforeEach(() => {
    mockSearch = ''
    mockCall.mockReset()
  })

  test('shows a localized hint when durable sign-in events are disabled', async () => {
    mockCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [],
        total: 0,
        page: 1,
        totalPages: 0,
        durableEventsEnabled: false,
      },
    })

    renderWithProviders(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-durable-events-hint')).toBeInTheDocument()
    })
    const alert = screen.getByTestId('sign-ins-durable-events-hint')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveAttribute('data-status', 'information')
    expect(alert).toHaveAttribute('data-style', 'lighter')
    expect(alert).toHaveTextContent('security.signIns.durableEventsDisabled.title')
    expect(alert).toHaveTextContent('security.signIns.durableEventsDisabled.description')
    expect(screen.queryByRole('heading', { level: 5 })).not.toBeInTheDocument()
  })

  test('does not show the hint while the initial request is still loading', () => {
    mockCall.mockReturnValue(new Promise(() => {}))

    renderWithProviders(<SignInActivityPage />)

    expect(screen.getByTestId('sign-ins-table')).toHaveAttribute('data-loading', 'true')
    expect(screen.queryByTestId('sign-ins-durable-events-hint')).not.toBeInTheDocument()
  })

  test('shows the hint even when historical sign-in rows already exist', async () => {
    mockCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [{
          id: '20a412f6-4bef-4d61-81e9-17f2bd581271',
          occurredAt: '2026-12-30T10:00:00.000Z',
          result: 'success',
          reason: null,
          ipAddress: '203.0.113.7',
          userAgent: 'Firefox/132',
          browserName: 'Firefox',
          browserMajor: '132',
          osName: 'Linux',
          deviceType: 'desktop',
          isNewDevice: false,
          mfaStatus: 'not_required',
          userId: 'b718673c-d7d3-465a-a12e-765ff2b93c15',
          email: 'staff@example.test',
          userName: 'Staff User',
        }],
        total: 1,
        page: 1,
        totalPages: 1,
        durableEventsEnabled: false,
      },
    })

    renderWithProviders(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-durable-events-hint')).toBeInTheDocument()
    })
  })

  test('hides the hint when durable sign-in events are enabled', async () => {
    mockCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [],
        total: 0,
        page: 1,
        totalPages: 0,
        durableEventsEnabled: true,
      },
    })

    renderWithProviders(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-table')).toHaveAttribute('data-loading', 'false')
    })
    expect(screen.queryByTestId('sign-ins-durable-events-hint')).not.toBeInTheDocument()
  })

  test('does not show the hint on API error', async () => {
    mockCall.mockResolvedValue({
      ok: false,
      status: 500,
      result: null,
    })

    renderWithProviders(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-table')).toHaveAttribute('data-loading', 'false')
    })
    expect(screen.queryByTestId('sign-ins-durable-events-hint')).not.toBeInTheDocument()
  })
})
