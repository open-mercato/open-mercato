/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/backend/reports/report',
}))

import ReportBuilderPage from '../backend/reports/[id]/page'

const REPORT_ID = '11111111-1111-4111-8111-111111111111'

const DATASET = {
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'Deals',
  entityType: 'customers:deal',
  fields: [
    { key: 'title', labelKey: 'customers.deals.title', kind: 'text' },
    { key: 'status', labelKey: 'customers.deals.status', kind: 'enum', options: ['open', 'won'] },
    { key: 'amount', labelKey: 'customers.deals.amount', kind: 'money' },
    { key: 'expected_close_at', labelKey: 'customers.deals.close', kind: 'datetime', aggregations: ['min', 'max', 'count'] },
  ],
}

function mockReport(type: string, definition: Record<string, unknown>) {
  const report = { id: REPORT_ID, name: 'R', description: null, type, datasetId: 'customers.deals', folderId: 'f1', permission: 'edit', definition, parameters: [], version: 1, lastExecutedAt: null, updatedAt: null }
  apiCallMock.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { granted: ['reports.view', 'reports.author'] } }
    if (url.startsWith('/api/reports/reports')) return { ok: true, status: 200, result: { items: [report] } }
    if (url.startsWith('/api/reports/datasets/')) return { ok: true, status: 200, result: DATASET }
    if (url === '/api/reports/preview') return { ok: true, status: 200, result: { rows: [], total: 0 } }
    return { ok: false, status: 404, result: null }
  })
}

async function firstPreviewDefinition(): Promise<Record<string, unknown>> {
  renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
  await screen.findByTestId('reports-fields-sidebar')
  await waitFor(() => expect(apiCallMock.mock.calls.some(([url]) => url === '/api/reports/preview')).toBe(true), { timeout: 2000 })
  const call = apiCallMock.mock.calls.find(([url]) => url === '/api/reports/preview')!
  return JSON.parse(String((call[1] as { body: string }).body)).definition
}

beforeEach(() => {
  // These tests author the definition: open the Configure tab (a saved report opens on the Report tab).
  window.history.replaceState(null, '', '/?view=configure')
  apiCallMock.mockReset()
  window.localStorage.clear()
})

describe('BUILDER-10: the builder keeps definition options it does not edit', () => {
  it('keeps pivot granularity', async () => {
    mockReport('pivot', {
      type: 'pivot',
      rows: ['status'],
      cols: ['expected_close_at'],
      value: { field: 'amount', aggregation: 'sum', alias: 'v' },
      filters: [],
      granularity: { expected_close_at: 'quarter' },
    })
    const definition = await firstPreviewDefinition()
    expect(definition.granularity).toEqual({ expected_close_at: 'quarter' })
  })

  it('keeps chart axis labels and palette', async () => {
    mockReport('chart', {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['n'], xAxisLabel: 'Stage', yAxisLabel: 'Deals', palette: 'warm' },
      measures: [{ field: 'title', aggregation: 'count', alias: 'n' }],
      filters: [],
    })
    const definition = await firstPreviewDefinition()
    expect(definition.chart).toMatchObject({ type: 'bar', xField: 'status', yFields: ['n'], xAxisLabel: 'Stage', yAxisLabel: 'Deals', palette: 'warm' })
  })
})

describe('BUILDER-13: an empty zone still offers its picker', () => {
  it('shows "Add field" in an empty Group by zone', async () => {
    mockReport('grouped', { type: 'grouped', fields: [], groupBy: [], measures: [], filters: [], sort: [] })
    renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
    await screen.findByTestId('reports-fields-sidebar')
    const zone = await waitFor(() => {
      const node = document.querySelector('[data-zone-id="groupBy"]') as HTMLElement | null
      expect(node).not.toBeNull()
      return node as HTMLElement
    })
    expect(within(zone).getByRole('button', { name: /Add field/ })).toBeTruthy()
  })
})

describe('BUILDER-16: the dataset picker shows snapshot names, not raw ids', () => {
  it('labels a snapshot dataset by its name and a module dataset by label and id', () => {
    const { datasetOptionLabel } = jest.requireActual('../lib/snapshots') as typeof import('../lib/snapshots')
    const translate = (key: string, fallback: string) => (key === 'customers.reports.datasets.deals' ? 'Deals' : fallback)
    expect(datasetOptionLabel({ id: 'reports.snapshot_0d1d848697604b76836dbafade2d72d8', labelKey: 'Weekly pipeline' }, translate)).toBe('Weekly pipeline')
    expect(datasetOptionLabel({ id: 'customers.deals', labelKey: 'customers.reports.datasets.deals' }, translate)).toBe('Deals (customers.deals)')
  })

  it('the reports list labels datasets by name only (snapshot name, translated module label)', () => {
    const { datasetDisplayLabel } = jest.requireActual('../lib/snapshots') as typeof import('../lib/snapshots')
    const translate = (key: string, fallback: string) => (key === 'customers.reports.datasets.deals' ? 'Deals' : fallback)
    expect(datasetDisplayLabel({ id: 'reports.snapshot_0d1d848697604b76836dbafade2d72d8', labelKey: 'Weekly pipeline' }, translate)).toBe('Weekly pipeline')
    expect(datasetDisplayLabel({ id: 'customers.deals', labelKey: 'customers.reports.datasets.deals' }, translate)).toBe('Deals')
    expect(datasetDisplayLabel({ id: 'x.unknown', labelKey: 'x.reports.datasets.unknown' }, translate)).toBe('x.unknown')
  })
})
