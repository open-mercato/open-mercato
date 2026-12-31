/** @jest-environment jsdom */
import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

const mockApiCall = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockPush = jest.fn()

jest.mock('next/navigation.js', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    isLoading,
    error,
    emptyState,
    data,
  }: {
    isLoading?: boolean
    error?: React.ReactNode
    emptyState?: React.ReactNode
    data?: unknown[]
  }) => (
    <div data-testid="sign-ins-table" data-loading={String(Boolean(isLoading))}>
      {error}
      {!isLoading && !error && (!data || data.length === 0) ? emptyState : null}
    </div>
  ),
}))

jest.mock('../SignInDetail', () => ({
  SignInDetail: () => null,
}))

import SignInActivityPage from '../page'

describe('SignInActivityPage durable events hint', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('shows a localized hint when durable sign-in events are disabled', async () => {
    mockApiCall.mockResolvedValue({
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

    render(<SignInActivityPage />)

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
    mockApiCall.mockReturnValue(new Promise(() => {}))

    render(<SignInActivityPage />)

    expect(screen.getByTestId('sign-ins-table')).toHaveAttribute('data-loading', 'true')
    expect(screen.queryByTestId('sign-ins-durable-events-hint')).not.toBeInTheDocument()
  })

  test('shows the hint even when historical sign-in rows already exist', async () => {
    mockApiCall.mockResolvedValue({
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

    render(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-durable-events-hint')).toBeInTheDocument()
    })
  })

  test('hides the hint when durable sign-in events are enabled', async () => {
    mockApiCall.mockResolvedValue({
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

    render(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-table')).toHaveAttribute('data-loading', 'false')
    })
    expect(screen.queryByTestId('sign-ins-durable-events-hint')).not.toBeInTheDocument()
  })

  test('does not show the hint on API error', async () => {
    mockApiCall.mockResolvedValue({
      ok: false,
      status: 500,
      result: null,
    })

    render(<SignInActivityPage />)

    await waitFor(() => {
      expect(screen.getByTestId('sign-ins-table')).toHaveAttribute('data-loading', 'false')
    })
    expect(screen.queryByTestId('sign-ins-durable-events-hint')).not.toBeInTheDocument()
  })
})
