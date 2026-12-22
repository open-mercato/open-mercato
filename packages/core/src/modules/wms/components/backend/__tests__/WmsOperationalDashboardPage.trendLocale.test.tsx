/**
 * @jest-environment jsdom
 */

import { screen } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { BarChartProps } from '@open-mercato/ui/backend/charts'
import type { OperationalDashboardPayload } from '../../../lib/loadOperationalDashboard'
import WmsOperationalDashboardPage, { formatTrendMonthLabel } from '../WmsOperationalDashboardPage'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/charts', () => ({
  BarChart: ({ data, index }: BarChartProps) => (
    <div data-testid="mock-bar-chart">
      {data.map((item, idx) => (
        <span key={idx} data-testid="trend-month-label">
          {String(item[index] ?? '')}
        </span>
      ))}
    </div>
  ),
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/wms',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}))

describe('WmsOperationalDashboardPage monthly trends localization', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('formats monthly trend labels in the active pl locale and falls back to month when monthStart is absent', async () => {
    const payload: OperationalDashboardPayload = {
      lastUpdatedAt: '2026-02-15T12:00:00.000Z',
      warehouseId: null,
      kpis: [],
      expiryLots: [],
      monthlyTrends: [
        { month: 'Nov', monthStart: '2025-11-01T00:00:00.000Z', receive: 4, allocate: 1 },
        { month: 'Dec', monthStart: '2025-12-01T00:00:00.000Z', receive: 2, allocate: 3 },
        { month: 'Jan', monthStart: '2026-01-01T00:00:00.000Z', receive: 5, allocate: 2 },
        { month: 'Feb', monthStart: '2026-02-01T00:00:00.000Z', receive: 1, allocate: 0 },
        { month: 'LegacyMonth', receive: 1, allocate: 1 },
      ],
      recentActivity: [],
    }

    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/dashboard/operational?')) {
        return { ok: true, result: payload }
      }
      return { ok: true, result: { items: [], total: 0 } }
    })

    emitOrganizationScopeChanged({ tenantId: 'tenant', organizationId: 'org-pl' })
    renderWithProviders(<WmsOperationalDashboardPage />, { locale: 'pl' })

    const labels = await screen.findAllByTestId('trend-month-label')
    const plFormatter = new Intl.DateTimeFormat('pl', { month: 'short', timeZone: 'UTC' })
    const expected = [
      plFormatter.format(new Date('2025-11-01T00:00:00.000Z')),
      plFormatter.format(new Date('2025-12-01T00:00:00.000Z')),
      plFormatter.format(new Date('2026-01-01T00:00:00.000Z')),
      plFormatter.format(new Date('2026-02-01T00:00:00.000Z')),
      'LegacyMonth',
    ]

    expect(labels.map((node) => node.textContent)).toEqual(expected)
    expect(expected.slice(0, 4)).not.toEqual(['Nov', 'Dec', 'Jan', 'Feb'])
  })

  it('formatTrendMonthLabel falls back to month for missing or invalid monthStart', () => {
    const formatter = new Intl.DateTimeFormat('pl', { month: 'short', timeZone: 'UTC' })
    expect(formatTrendMonthLabel({ month: 'Jan' }, formatter)).toBe('Jan')
    expect(formatTrendMonthLabel({ month: 'Jan', monthStart: 'not-a-date' }, formatter)).toBe('Jan')
    expect(
      formatTrendMonthLabel({ month: 'Jan', monthStart: '2026-01-01T00:00:00.000Z' }, formatter),
    ).toBe(formatter.format(new Date('2026-01-01T00:00:00.000Z')))
  })
})
