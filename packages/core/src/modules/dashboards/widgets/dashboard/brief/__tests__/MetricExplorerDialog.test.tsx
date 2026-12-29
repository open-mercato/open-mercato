/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PreparedExport } from '@open-mercato/shared/lib/crud/exporters'
import type { WidgetDataRequest, WidgetDataResponse } from '../../../../services/widgetDataService'
import { MetricExplorerDialog } from '../MetricExplorerDialog'

const mockFetch = jest.fn<Promise<WidgetDataResponse>, [WidgetDataRequest]>()
const mockExport = jest.fn((_data: PreparedExport) => ({ fileExtension: 'csv', body: '', contentType: 'text/csv' }))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en-GB',
  useT: () => (key: string) => key,
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({ createLogger: () => ({ child: () => ({ error: jest.fn() }) }) }))
jest.mock('@open-mercato/ui/backend/dashboard/widgetData', () => ({ useWidgetData: () => mockFetch }))
jest.mock('@open-mercato/ui/primitives/date-locale-settings', () => ({
  ...jest.requireActual('@open-mercato/ui/primitives/date-locale-settings'),
  useWeekStartsOn: () => 1,
}))
jest.mock('@open-mercato/shared/lib/crud/exporters', () => ({
  serializeExport: (data: PreparedExport) => mockExport(data),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/charts', () => ({
  BreakdownList: jest.requireActual('@open-mercato/ui/backend/charts/BreakdownList').BreakdownList,
  relativeChange: () => null,
  KpiCard: ({ title, value, comparisonLabel }: { title: string; value: number | null; comparisonLabel?: string }) => (
    <span data-testid={title} data-note={comparisonLabel}>{value}</span>
  ),
  Sparkline: ({ pointLabels }: { pointLabels: string[] }) => <span data-testid="chart">{pointLabels.join(',')}</span>,
}))

const range = { from: '2026-10-01', to: '2026-10-07', compare: 'none' as const }
const props = { metricKey: 'orders' as const, title: 'Orders', range, onOpenChange: jest.fn() }
const exportButton = () => screen.getByRole('button', { name: 'dashboards.explorer.export.label' })
const selectCustomers = () => fireEvent.click(screen.getByRole('radio', { name: 'dashboards.explorer.dimension.customerEntityId' }))
const response = (data: WidgetDataResponse['data'], value: number, truncated = false): WidgetDataResponse => ({
  value, data, metadata: { fetchedAt: '2026-10-07T12:00:00Z', recordCount: data.length, truncated },
})
const groups = (count: number) => Array.from({ length: count }, (_, index) => ({ groupKey: 'Customer ' + (index + 1), value: 1 }))

describe('MetricExplorerDialog', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(2026, 9, 7, 12) })
    mockFetch.mockReset().mockResolvedValue(response([], 10))
    mockExport.mockClear()
    URL.createObjectURL = jest.fn(() => 'blob:test')
    URL.revokeObjectURL = jest.fn()
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  it('keeps the clipped first week on the chart and CSV without skewing the average or peak date', async () => {
    mockFetch.mockResolvedValue(response([
      { groupKey: '2026-08-31', value: 1000 },
      { groupKey: '2026-09-07', value: 4 },
      { groupKey: '2026-09-14', value: 9 },
      { groupKey: '2026-09-21', value: 6 },
      { groupKey: '2026-09-28', value: 5 },
    ], 1024))
    render(<MetricExplorerDialog {...props} range={{ ...range, from: '2026-09-02', to: '2026-10-04' }} />)
    expect(await screen.findByTestId('chart')).toHaveTextContent('31 Aug,7 Sept,14 Sept,21 Sept,28 Sept')
    expect(screen.getByTestId('dashboards.explorer.facts.average')).toHaveTextContent(/^6$/)
    const peak = screen.getByTestId('dashboards.explorer.facts.peak')
    expect(peak).toHaveTextContent(/^9$/)
    expect(peak).toHaveAttribute('data-note', '14 Sept')
    expect(screen.queryByText('dashboards.widgets.brief.detail.legendInProgress')).toBeNull()
    fireEvent.click(exportButton())
    const rows = mockExport.mock.calls[0][0].rows
    expect(rows).toHaveLength(5)
    expect(rows[0]).toEqual({ date: '2026-08-31', value: 1000 })
  })

  it('exports observed AOV dates and excludes the unfinished day from facts on short series', async () => {
    mockFetch.mockResolvedValue(response([
      { groupKey: '2026-10-02', value: 80 },
      { groupKey: '2026-10-03', value: null },
      { groupKey: '2026-10-05', value: 120 },
      { groupKey: '2026-10-07', value: 250 },
    ], 150))
    render(<MetricExplorerDialog {...props} metricKey="aov" title="AOV" />)
    expect(await screen.findByTestId('chart')).toHaveTextContent('2 Oct,5 Oct,7 Oct')
    expect(screen.getByTestId('dashboards.explorer.facts.average')).toHaveTextContent('100')
    expect(screen.getByTestId('dashboards.explorer.facts.peak')).toHaveTextContent('120')
    fireEvent.click(exportButton())
    expect(mockExport.mock.calls[0][0].rows).toEqual([
      { date: '2026-10-02', value: 80 }, { date: '2026-10-05', value: 120 }, { date: '2026-10-07', value: 250 },
    ])
  })

  it('keeps all ten customers in the export and accounts for the ones outside the panel', async () => {
    render(<MetricExplorerDialog {...props} />)
    await screen.findByTestId('chart')
    mockFetch.mockResolvedValueOnce(response(groups(10), 10))
    selectCustomers()
    await screen.findByText('Customer 1')
    expect(mockFetch.mock.calls[2][0].groupBy?.limit).toBeUndefined()
    const visibleCustomers = screen.getAllByText(/^Customer /).length
    expect(screen.getByText('dashboards.analytics.labels.other').parentElement)
      .toHaveTextContent(String((10 - visibleCustomers) * 10) + '%')
    fireEvent.click(exportButton())
    const data = mockExport.mock.calls[0][0]
    expect(data.rows).toHaveLength(10)
    expect(data.rows[9]).toEqual({ group: 'Customer 10', value: 1, share: 10 })
  })

  it('accounts for customers past the service cap in Other and the share denominator', async () => {
    render(<MetricExplorerDialog {...props} />)
    await screen.findByTestId('chart')
    mockFetch.mockResolvedValueOnce(response(groups(100), 125, true))
    selectCustomers()
    await screen.findByText('Customer 1')
    fireEvent.click(exportButton())
    const data = mockExport.mock.calls[0][0]
    expect(data.rows).toHaveLength(101)
    expect(data.rows[100]).toEqual({ group: 'dashboards.analytics.labels.other', value: 25, share: 20 })
  })

  it('labels capped averages and omits shares of averages in the panel and CSV', async () => {
    render(<MetricExplorerDialog {...props} metricKey="aov" title="AOV" />)
    await waitFor(() => expect(screen.getByTestId('dashboards.explorer.facts.current')).toHaveTextContent('10'))
    mockFetch.mockResolvedValueOnce(response(groups(100), 1, true))
    selectCustomers()
    expect(await screen.findByText('dashboards.explorer.limited')).toBeInTheDocument()
    expect(screen.getByText('Customer 1').parentElement).not.toHaveTextContent('%')
    fireEvent.click(exportButton())
    const data = mockExport.mock.calls[0][0]
    expect(data.rows).toHaveLength(100)
    expect(data.columns.map((column) => column.field)).toEqual(['group', 'value'])
    expect(data.rows[0]).toEqual({ group: 'Customer 1', value: 1 })
  })

  it('disables a previous period’s download immediately and after a failed reload', async () => {
    const { rerender } = render(<MetricExplorerDialog {...props} />)
    await screen.findByTestId('chart')
    expect(exportButton()).toBeEnabled()
    mockFetch.mockRejectedValueOnce(new Error('Load failed'))
    rerender(<MetricExplorerDialog {...props} range={{ ...range, from: '2026-10-02' }} />)
    expect(exportButton()).toBeDisabled()
    await screen.findByText('dashboards.explorer.error')
    expect(exportButton()).toBeDisabled()
    expect(screen.queryByTestId('chart')).toBeNull()
  })

  it('clears stale groups after a failed range switch and recovers when selecting time', async () => {
    const { rerender } = render(<MetricExplorerDialog {...props} />)
    await screen.findByTestId('chart')
    mockFetch.mockResolvedValueOnce(response(groups(10), 10))
    selectCustomers()
    await screen.findByText('Customer 1')
    expect(exportButton()).toBeEnabled()
    mockFetch.mockImplementation(async (request) => {
      if (request.groupBy?.field === 'customerEntityId') throw new Error('Breakdown failed')
      return response([], 20)
    })
    rerender(<MetricExplorerDialog {...props} range={{ ...range, from: '2026-10-02' }} />)
    expect(exportButton()).toBeDisabled()
    await screen.findByText('dashboards.explorer.error')
    expect(exportButton()).toBeDisabled()
    expect(screen.queryByText('Customer 1')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'dashboards.explorer.dimension.time' }))
    await screen.findByTestId('chart')
    expect(exportButton()).toBeEnabled()
  })
})
