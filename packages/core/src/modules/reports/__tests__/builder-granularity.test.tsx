/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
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

const REPORT_ID = '22222222-2222-4222-8222-222222222222'

const REPORT = {
  id: REPORT_ID,
  name: 'Deals by month',
  description: null,
  type: 'grouped',
  datasetId: 'customers.deals',
  folderId: 'f1',
  permission: 'edit',
  definition: {
    type: 'grouped',
    fields: [],
    groupBy: ['created_at', 'status'],
    measures: [{ field: 'amount', aggregation: 'sum' }],
    filters: [],
    sort: [],
  },
  parameters: [],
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
    { key: 'created_at', labelKey: 'Created at', kind: 'datetime' },
    { key: 'status', labelKey: 'Status', kind: 'enum', options: ['open', 'won'] },
    { key: 'amount', labelKey: 'Amount', kind: 'money' },
  ],
}

function previewCalls(): unknown[][] {
  return apiCallMock.mock.calls.filter(([url]) => url === '/api/reports/preview')
}

function previewDefinition(index: number): Record<string, unknown> {
  return JSON.parse(String((previewCalls()[index][1] as { body: string }).body)).definition
}

beforeEach(() => {
  // These tests author the definition: open the Configure tab (a saved report opens on the Report tab).
  window.history.replaceState(null, '', '/?view=configure')
  apiCallMock.mockReset()
  flashMock.mockReset()
  window.localStorage.clear()
  apiCallMock.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { granted: ['reports.view', 'reports.author'] } }
    if (url.startsWith('/api/reports/reports')) return { ok: true, status: 200, result: { items: [REPORT] } }
    if (url.startsWith('/api/reports/datasets/')) return { ok: true, status: 200, result: DATASET }
    if (url === '/api/reports/preview') return { ok: true, status: 200, result: { rows: [], total: 0 } }
    return { ok: false, status: 404, result: null }
  })
})

async function renderPage() {
  renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
  await screen.findByTestId('reports-fields-sidebar')
  await waitFor(() => expect(previewCalls()).toHaveLength(1), { timeout: 2000 })
}

describe('builder: date granularity on group keys', () => {
  it('offers a date bucket only on the date group key chip', async () => {
    await renderPage()
    const selects = screen.getAllByTestId('reports-granularity-select')
    expect(selects).toHaveLength(1)
    expect((selects[0] as HTMLSelectElement).value).toBe('')
    const options = Array.from((selects[0] as HTMLSelectElement).options).map((option) => option.value)
    expect(options).toEqual(['', 'day', 'week', 'month', 'quarter', 'year'])
  })

  it('sends the picked bucket in the definition and clears it with the chip', async () => {
    await renderPage()
    fireEvent.change(screen.getByTestId('reports-granularity-select'), { target: { value: 'month' } })
    await waitFor(() => expect(previewCalls()).toHaveLength(2), { timeout: 2000 })
    expect(previewDefinition(1).granularity).toEqual({ created_at: 'month' })

    fireEvent.click(screen.getByRole('button', { name: 'Remove created_at' }))
    await waitFor(() => expect(previewCalls()).toHaveLength(3), { timeout: 2000 })
    expect(previewDefinition(2).groupBy).toEqual(['status'])
    expect(previewDefinition(2).granularity).toBeUndefined()
    expect(screen.queryByTestId('reports-granularity-select')).toBeNull()
  })

  it('sets the exact value back when "Exact value" is picked', async () => {
    await renderPage()
    const select = screen.getByTestId('reports-granularity-select')
    fireEvent.change(select, { target: { value: 'year' } })
    await waitFor(() => expect(previewCalls()).toHaveLength(2), { timeout: 2000 })
    fireEvent.change(select, { target: { value: '' } })
    await waitFor(() => expect(previewCalls()).toHaveLength(3), { timeout: 2000 })
    expect(previewDefinition(2).granularity).toBeUndefined()
  })
})
