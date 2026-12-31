/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const apiCallOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, operation: () => Promise<unknown>) => operation(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/reports/report',
  useSearchParams: () => new URLSearchParams(),
}))

import ReportBuilderPage from '../backend/reports/[id]/page'

const REPORT_ID = '33333333-3333-4333-8333-333333333333'

const DEFINITION = {
  type: 'flat_list',
  fields: ['title', 'customer.name', 'size'],
  filters: [
    { kind: 'literal', field: 'status', op: 'eq', value: 'open' },
    { kind: 'relative_date', field: 'created_at', op: 'within', anchor: 'today', offset: -30, unit: 'day' },
  ],
  filterLogic: '1 OR 2',
  sort: [],
  buckets: [{ alias: 'size', label: 'Deal size', field: 'amount', kind: 'ranges', ranges: [{ upTo: 1000, label: 'Small' }] }],
  crossFilters: [{ relation: 'activities', with: false }],
  conditionalFormats: [{ column: 'title', rules: [{ op: 'is_null', tone: 'warning' }] }],
}

const REPORT = {
  id: REPORT_ID,
  name: 'Deals',
  description: null,
  type: 'flat_list',
  datasetId: 'customers.deals',
  folderId: 'f1',
  permission: 'edit',
  definition: DEFINITION,
  parameters: [],
  version: 4,
  lastExecutedAt: null,
  updatedAt: null,
}

const DATASET = {
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'Deals',
  entityType: 'customers:deal',
  fields: [
    { key: 'title', labelKey: 'Title', kind: 'text' },
    { key: 'status', labelKey: 'Status', kind: 'enum', options: ['open', 'won'] },
    { key: 'amount', labelKey: 'Amount', kind: 'money' },
    { key: 'created_at', labelKey: 'Created', kind: 'datetime' },
  ],
  joins: [
    { id: 'customer', labelKey: 'Customers', available: true, fields: [{ key: 'name', labelKey: 'Name', kind: 'text' }] },
    { id: 'pipeline', labelKey: 'Pipelines', available: false, fields: [] },
  ],
  relations: [{ id: 'activities', dataset: 'customers.activities', labelKey: 'Activities', fields: [{ key: 'type', labelKey: 'Type', kind: 'text' }] }],
}

describe('builder page: authoring definition', () => {
  beforeEach(() => {
    // These tests author the definition: open the Configure tab (a saved report opens on the Report tab).
    window.history.replaceState(null, '', '/?view=configure')
    apiCallMock.mockReset()
    apiCallOrThrowMock.mockReset()
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: {} })
    window.localStorage.clear()
    apiCallMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { granted: ['reports.view', 'reports.author'] } }
      if (url.startsWith('/api/reports/reports')) return { ok: true, status: 200, result: { items: [REPORT] } }
      if (url.startsWith('/api/reports/datasets/')) return { ok: true, status: 200, result: DATASET }
      if (url === '/api/reports/preview') return { ok: true, status: 200, result: { rows: [], total: 0 } }
      return { ok: false, status: 404, result: null }
    })
  })

  it('lists joined and computed fields in groups and saves the authoring extras unchanged', async () => {
    renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
    const sidebar = await screen.findByTestId('reports-fields-sidebar')
    const groups = within(sidebar).getAllByTestId('reports-fields-group').map((node) => node.textContent)
    expect(groups).toEqual(['customer'])
    expect(within(screen.getByTestId('reports-computed-section')).getByText('Deal size')).toBeTruthy()
    // Under its group heading a joined field shows its own name; chips keep the full label.
    expect(within(sidebar).getByText('name')).toBeTruthy()
    expect(within(sidebar).queryByText('customer › name')).toBeNull()
    expect(within(sidebar).getByText('Deal size')).toBeTruthy()
    expect(screen.getAllByText('customer › name').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('tab', { name: /Filters/ }))
    const logic = await screen.findByTestId('reports-filter-logic-input')
    expect((logic as HTMLInputElement).value).toBe('1 OR 2')
    expect(screen.getAllByTestId('reports-filter-number').map((node) => node.textContent)).toEqual(['1', '2'])
    expect(screen.getByTestId('reports-relative-date-filter')).toBeTruthy()
    expect((screen.getByTestId('reports-cross-filter-mode') as HTMLSelectElement).value).toBe('without')
    fireEvent.change(logic, { target: { value: '1 AND 3' } })
    expect(screen.getByTestId('reports-filter-logic-error').textContent).toContain('Filter 3 does not exist')
    fireEvent.change(logic, { target: { value: '1 OR 2' } })

    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalled())
    const body = JSON.parse(String((apiCallOrThrowMock.mock.calls[0][1] as { body: string }).body))
    expect(body.definition).toEqual(DEFINITION)
  })
})
