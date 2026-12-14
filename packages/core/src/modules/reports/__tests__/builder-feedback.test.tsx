/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const flashMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/backend/reports/report',
  useSearchParams: () => new URLSearchParams(),
}))

import ReportBuilderPage from '../backend/reports/[id]/page'

const REPORT_ID = '11111111-1111-4111-8111-111111111111'

const REPORT = {
  id: REPORT_ID,
  name: 'Deals',
  description: null,
  type: 'flat_list',
  datasetId: 'customers.deals',
  folderId: 'f1',
  permission: 'edit',
  definition: { type: 'flat_list', fields: ['title'], filters: [], sort: [{ field: 'title', dir: 'asc' }] },
  parameters: [{ key: 'region', kind: 'string' }],
  version: 1,
  lastExecutedAt: null,
  updatedAt: null,
}

const DATASET = {
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'Deals',
  entityType: 'customers:deal',
  fields: [
    { key: 'title', labelKey: 'customers.deals.title', kind: 'text' },
    { key: 'status', labelKey: 'customers.deals.status', kind: 'enum', options: ['open', 'won'] },
    { key: 'amount', labelKey: 'customers.deals.amount', kind: 'money' },
  ],
}

function previewCalls(): unknown[][] {
  return apiCallMock.mock.calls.filter(([url]) => url === '/api/reports/preview')
}

let grantedFeatures: string[] = ['reports.view', 'reports.author', 'reports.export']
let runResponse: { ok: boolean; status: number; result: unknown } = {
  ok: true,
  status: 200,
  result: { mode: 'sync', rows: [{ title: 'A' }], total: 1, meta: { fields: ['title'] } },
}

function runCalls(): unknown[][] {
  return apiCallMock.mock.calls.filter(([url]) => typeof url === 'string' && url.endsWith('/run'))
}

function setup() {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { granted: grantedFeatures } }
    if (url.endsWith('/run')) return runResponse
    if (url.startsWith('/api/reports/reports')) return { ok: true, status: 200, result: { items: [REPORT] } }
    if (url.startsWith('/api/reports/datasets/')) return { ok: true, status: 200, result: DATASET }
    if (url === '/api/reports/preview') return { ok: true, status: 200, result: { rows: [{ title: 'A' }], total: 1 } }
    return { ok: false, status: 404, result: null }
  })
}

async function renderPage() {
  renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
  await screen.findByTestId('reports-fields-sidebar')
  await waitFor(() => expect(previewCalls()).toHaveLength(1), { timeout: 2000 })
}


describe('report builder: feedback round (tabs, filters, parameters, navigation)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/?view=configure')
    apiCallMock.mockReset()
    flashMock.mockReset()
    window.localStorage.clear()
    grantedFeatures = ['reports.view', 'reports.author', 'reports.export']
    runResponse = {
      ok: true,
      status: 200,
      result: { mode: 'sync', rows: [{ title: 'A' }], total: 1, meta: { fields: ['title'] } },
    }
    setup()
  })

  it('keeps focus in the parameter key while typing', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('tab', { name: /Parameters/ }))
    const input = screen.getByDisplayValue('region') as HTMLInputElement
    input.focus()
    fireEvent.change(input, { target: { value: 'regionC' } })
    fireEvent.change(input, { target: { value: 'regionCo' } })
    expect(screen.getByDisplayValue('regionCo')).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(screen.getByTestId('reports-parameters-intro')).toBeTruthy()
    expect(screen.getByTestId('reports-parameter-usage').textContent).toContain('Not used by any filter yet')
  })

  it('adds an enum filter as a multi-select that is not applied until a value is picked', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('tab', { name: /Filters/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }))
    fireEvent.click(screen.getByRole('button', { name: /^status status/ }))
    expect(screen.getByTestId('reports-filter-not-applied')).toBeTruthy()
    const trigger = screen.getByTestId('reports-filter-enum-multiselect')
    expect(trigger.textContent).toContain('Pick a value')
    const opSelect = trigger.closest('div')!.querySelector('select') as HTMLSelectElement
    expect(opSelect.value).toBe('in')
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'open' }))
    await waitFor(() => expect(screen.queryByTestId('reports-filter-not-applied')).toBeNull())
    expect(screen.getByTestId('reports-filter-enum-multiselect').textContent).toContain('open')
  })

  it('shows Export only on the Report tab', async () => {
    await renderPage()
    expect(screen.queryByRole('button', { name: /^Export$/ })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Report' }))
    expect(await screen.findByRole('button', { name: /^Export$/ })).toBeTruthy()
  })

  it('goes back to the dashboard the report was opened from', async () => {
    window.history.replaceState(null, '', '/?view=configure&returnTo=%2Fbackend%2Freports%2Fdashboards%2Fd1')
    await renderPage()
    const back = screen.getByRole('link', { name: 'Back to dashboard' })
    expect(back.getAttribute('href')).toBe('/backend/reports/dashboards/d1')
    expect(screen.queryByText('Back to reports')).toBeNull()
  })

  it('ignores a returnTo outside the dashboards', async () => {
    window.history.replaceState(null, '', '/?view=configure&returnTo=https%3A%2F%2Fevil.example')
    await renderPage()
    expect(screen.getByRole('link', { name: 'Back to reports' }).getAttribute('href')).toBe('/backend/reports')
  })

  it('lists computed fields in the palette and adds a new one straight into the zone', async () => {
    await renderPage()
    expect(screen.queryByRole('tab', { name: 'Totals' })).toBeNull()
    expect(screen.queryByRole('tab', { name: /Computed/ })).toBeNull()
    fireEvent.click(screen.getAllByTestId('reports-add-computed-field')[0])
    fireEvent.click(screen.getByTestId('reports-add-computed-buckets'))
    fireEvent.change(await screen.findByTestId('reports-bucket-alias'), { target: { value: 'size' } })
    fireEvent.change(screen.getByTestId('reports-bucket-label'), { target: { value: 'Deal size' } })
    fireEvent.change(screen.getByTestId('reports-bucket-field'), { target: { value: 'amount' } })
    const [upTo, label] = Array.from(screen.getAllByTestId('reports-bucket-range')[0].querySelectorAll('input'))
    fireEvent.change(upTo, { target: { value: '1000' } })
    fireEvent.change(label, { target: { value: 'Small' } })
    fireEvent.change(screen.getByTestId('reports-bucket-other'), { target: { value: 'Large' } })
    fireEvent.click(screen.getByTestId('reports-bucket-submit'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Deal size' })).toBeTruthy())
    expect(screen.getByTestId('reports-computed-section').textContent).toContain('Deal size')
    expect(screen.getAllByRole('button', { name: 'Edit Deal size' }).length).toBeGreaterThanOrEqual(2)
  })
})
