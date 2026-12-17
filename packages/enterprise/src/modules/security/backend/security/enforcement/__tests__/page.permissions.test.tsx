/** @jest-environment jsdom */
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

const mockApiCall = jest.fn()
const mockReportTelemetryError = jest.fn()
let lastDataTableFilters: Array<{ id: string }> = []
let lastCreateAllowedAudiences: string[] | undefined

jest.mock('next/navigation.js', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({
  useUrlSearchState: () => ['', jest.fn()],
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation()),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ filters }: { filters?: Array<{ id: string }> }) => {
    lastDataTableFilters = filters ?? []
    return <div data-testid="enforcement-table" data-filters={(filters ?? []).map((item) => item.id).join(',')} />
  },
}))

jest.mock('../../../../components/EnforcementPolicyForm', () => ({
  __esModule: true,
  default: ({ allowedAudiences }: { allowedAudiences?: string[] }) => {
    lastCreateAllowedAudiences = allowedAudiences
    return <div data-testid="enforcement-create-form" data-audiences={(allowedAudiences ?? []).join(',')} />
  },
}))

import SecurityEnforcementPage from '../page'
import SecurityEnforcementCreatePage from '../create/page'

describe('Security enforcement pages feature-check error handling', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    lastDataTableFilters = []
    lastCreateAllowedAudiences = undefined
  })

  test('SecurityEnforcementPage reports a rejected feature check, fails closed on backoffice filter, and recovers on retry', async () => {
    const failure = new Error('Network unavailable')
    let featureCheckCalls = 0
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/security/enforcement') {
        return { ok: true, status: 200, result: { items: [] } }
      }
      if (url === '/api/auth/feature-check') {
        featureCheckCalls += 1
        if (featureCheckCalls === 1) throw failure
        return { ok: true, status: 200, result: { granted: ['security.admin.manage', 'security.portal_mfa.manage'] } }
      }
      throw new Error(`Unexpected url: ${url}`)
    })

    render(<SecurityEnforcementPage />)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to verify enforcement permissions.')
    })
    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'security',
      code: 'security.enforcement.feature_check_failed',
    })
    expect(lastDataTableFilters.some((item) => item.id === 'audience')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(lastDataTableFilters.some((item) => item.id === 'audience')).toBe(true)
    })
  })

  test('SecurityEnforcementPage handles non-ok feature check without exposing backoffice filter', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/security/enforcement') {
        return { ok: true, status: 200, result: { items: [] } }
      }
      if (url === '/api/auth/feature-check') {
        return { ok: false, status: 503, result: null }
      }
      throw new Error(`Unexpected url: ${url}`)
    })

    render(<SecurityEnforcementPage />)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to verify enforcement permissions.')
    })
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('503') }),
      { module: 'security', code: 'security.enforcement.feature_check_failed' },
    )
    expect(lastDataTableFilters.some((item) => item.id === 'audience')).toBe(false)
  })

  test('SecurityEnforcementCreatePage reports feature-check failure, withholds form until retry succeeds, and scopes audiences', async () => {
    let calls = 0
    mockApiCall.mockImplementation(async (url: string) => {
      if (url !== '/api/auth/feature-check') throw new Error(`Unexpected url: ${url}`)
      calls += 1
      if (calls === 1) return { ok: false, status: 500, result: null }
      return { ok: true, status: 200, result: { granted: ['security.portal_mfa.manage'] } }
    })

    render(<SecurityEnforcementCreatePage />)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Failed to verify enforcement permissions.')
    })
    expect(screen.queryByTestId('enforcement-create-form')).not.toBeInTheDocument()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('500') }),
      { module: 'security', code: 'security.enforcement.feature_check_failed' },
    )

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => {
      expect(screen.getByTestId('enforcement-create-form')).toBeInTheDocument()
    })
    expect(lastCreateAllowedAudiences).toEqual(['portal'])
  })
})
