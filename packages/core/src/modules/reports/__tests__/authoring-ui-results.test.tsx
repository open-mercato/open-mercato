/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { ConditionalFormat } from '@open-mercato/shared/modules/reports/dsl'

const apiCallMock = jest.fn()
const routerReplace = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: routerReplace }),
  usePathname: () => '/backend/reports/report',
  useSearchParams: () => new URLSearchParams(),
}))

import { ResultTable } from '../backend/reports/[id]/components/ResultView'
import { ReportResultView, visibleRows } from '../widgets/injection/record-embed-host/ReportResultView'
import { buildRunRequestBody, readDetailsParam, withDetailsParam } from '../backend/reports/[id]/components/authoring-helpers'
import { defaultDefinition, type BuilderDefinition } from '../lib/definition-migrate'
import ReportBuilderPage from '../backend/reports/[id]/page'

const t: TranslateFn = (key, fallbackOrParams, params) => {
  const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
  const vars = typeof fallbackOrParams === 'object' ? fallbackOrParams : params
  if (!vars) return fallback
  return fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`))
}

const FORMATS: ConditionalFormat[] = [
  { column: 'sum_amount', rules: [{ op: 'gte', value: 100, tone: 'success' }, { op: 'lt', value: 10, tone: 'error' }] },
]

const GROUPED: BuilderDefinition = {
  ...defaultDefinition('grouped'),
  groupBy: ['region', 'status'],
  measures: [{ field: 'amount', aggregation: 'sum' }],
} as BuilderDefinition

const ROLLUP_ROWS = [
  { region: 'EU', status: 'open', sum_amount: 150, _level: 0 },
  { region: 'EU', status: 'won', sum_amount: 5, _level: 0 },
  { region: 'EU', status: null, sum_amount: 155, _level: 1 },
  { region: 'US', status: 'open', sum_amount: 50, _level: 0 },
  { region: 'US', status: null, sum_amount: 50, _level: 1 },
  { region: null, status: null, sum_amount: 205, _level: -1 },
]

function renderTable(extra: Partial<React.ComponentProps<typeof ResultTable>> = {}) {
  renderWithProviders(
    <ResultTable
      rows={ROLLUP_ROWS}
      columnKeys={['region', 'status', 'sum_amount', '_level']}
      definition={GROUPED}
      fieldByKey={new Map()}
      canEditFormats={false}
      conditionalFormats={FORMATS}
      groupKeys={['region', 'status']}
      t={t}
      {...extra}
    />,
  )
}

describe('result table authoring features', () => {
  it('colours cells with the first matching conditional rule (DS status tokens)', () => {
    renderTable()
    const rows = screen.getAllByTestId('reports-result-row')
    const amountCell = (row: HTMLElement) => row.querySelectorAll('td')[2]
    expect(amountCell(rows[0]).className).toContain('bg-status-success-bg')
    expect(amountCell(rows[0]).getAttribute('data-tone')).toBe('success')
    expect(amountCell(rows[1]).className).toContain('bg-status-error-bg')
    expect(amountCell(rows[3]).getAttribute('data-tone')).toBeNull()
    expect(screen.queryByText('_level')).toBeNull()
  })

  it('styles subtotal and total rows and collapses a group', () => {
    renderTable()
    const kinds = screen.getAllByTestId('reports-result-row').map((row) => row.getAttribute('data-row-kind'))
    expect(kinds).toEqual(['detail', 'detail', 'subtotal', 'detail', 'subtotal', 'total'])
    expect(screen.getByText('Grand total')).toBeTruthy()
    const [euToggle] = screen.getAllByTestId('reports-result-group-toggle')
    fireEvent.click(euToggle)
    expect(screen.getAllByTestId('reports-result-row').map((row) => row.getAttribute('data-row-kind')))
      .toEqual(['subtotal', 'detail', 'subtotal', 'total'])
    expect(euToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(euToggle)
    expect(screen.getAllByTestId('reports-result-row')).toHaveLength(6)
  })

  it('lists Details rows indented under their group, linked to the record', () => {
    renderTable({
      recordHref: '/backend/customers/deals/{id}',
      details: {
        rows: [
          { _group: 0, id: 'd1', title: 'Deal A', amount: 100 },
          { _group: 0, id: 'd2', title: 'Deal B', amount: 50 },
          { _group: 3, id: 'd3', title: 'Deal C', amount: 50 },
        ],
        fields: ['title', 'amount'],
        columns: [{ key: 'title', kind: 'text' }, { key: 'amount', kind: 'float' }],
      },
    })
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent)
    expect(headers).toEqual(['region', 'status', 'title', 'amount', 'sum · amount'])
    const body = screen.getAllByRole('row').slice(1)
    expect(body.map((row) => row.getAttribute('data-testid'))).toEqual([
      'reports-result-row',
      'reports-result-detail-row',
      'reports-result-detail-row',
      'reports-result-row',
      'reports-result-row',
      'reports-result-row',
      'reports-result-detail-row',
      'reports-result-row',
      'reports-result-row',
    ])
    const links = screen.getAllByTestId('reports-result-detail-link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/backend/customers/deals/d1',
      '/backend/customers/deals/d2',
      '/backend/customers/deals/d3',
    ])
    expect(within(body[1]).getAllByRole('cell')[0].textContent).toBe('')
    expect(within(body[0]).getAllByRole('cell')[2].textContent).toBe('')
    expect(screen.queryByTestId('reports-show-records')).toBeNull()
  })

  it('opens the conditional format editor from the column menu', () => {
    const onConditionalFormatChange = jest.fn()
    renderTable({ canEditFormats: true, onColumnFormatChange: jest.fn(), onConditionalFormatChange })
    const triggers = screen.getAllByTestId('reports-conditional-format-trigger')
    fireEvent.click(triggers[2])
    const editor = screen.getByTestId('reports-conditional-format')
    expect(within(editor).getAllByTestId('reports-conditional-rule')).toHaveLength(2)
    const [firstValue] = within(editor).getAllByRole('textbox', { name: 'value' })
    fireEvent.change(firstValue, { target: { value: '200' } })
    expect(onConditionalFormatChange).toHaveBeenLastCalledWith('sum_amount', [
      { op: 'gte', value: 200, tone: 'success' },
      { op: 'lt', value: 10, tone: 'error' },
    ])
  })
})

describe('details helpers', () => {
  it('builds the run body with drill and details', () => {
    expect(buildRunRequestBody({ mode: 'sync', params: {}, drill: [{ field: 'region', op: 'eq', value: 'EU' }], details: true, cursor: 'c1' }))
      .toEqual({ mode: 'sync', tier: 'run', timeZone: expect.any(String), cursor: 'c1', params: {}, drill: [{ field: 'region', op: 'eq', value: 'EU' }], details: true })
    expect(buildRunRequestBody({ mode: 'async', params: { a: 1 }, drill: [] })).toEqual({ mode: 'async', tier: 'run', timeZone: expect.any(String), params: { a: 1 } })
  })

  it('asks for a fresh result only when the Run button sets refresh', () => {
    expect(buildRunRequestBody({ mode: 'sync', params: {}, refresh: true })).toMatchObject({ refresh: true })
    expect(buildRunRequestBody({ mode: 'sync', params: {}, refresh: false })).not.toHaveProperty('refresh')
    expect(buildRunRequestBody({ mode: 'sync', params: {} })).not.toHaveProperty('refresh')
  })

  it('keeps "Show details" in the details URL parameter', () => {
    expect(readDetailsParam('?view=run&details=1')).toBe(true)
    expect(readDetailsParam('?details=0')).toBe(false)
    expect(withDetailsParam('/backend/reports/r1', '?view=run', true)).toBe('/backend/reports/r1?view=run&details=1')
    expect(withDetailsParam('/backend/reports/r1', '?details=1', false)).toBe('/backend/reports/r1')
  })
})

describe('embed result view tones', () => {
  it('applies conditional formats from the definition', () => {
    renderWithProviders(
      <ReportResultView
        rows={[{ region: 'EU', sum_amount: 150 }, { region: 'US', sum_amount: 3 }]}
        meta={{ fields: ['region', 'sum_amount'], columns: [{ key: 'sum_amount', kind: 'float', label: 'Revenue' }] }}
        definition={{ type: 'grouped', fields: [], groupBy: ['region'], measures: [{ field: 'amount', aggregation: 'sum' }], filters: [], sort: [], conditionalFormats: FORMATS }}
      />,
    )
    expect(screen.getByText('Revenue')).toBeTruthy()
    const cells = screen.getAllByRole('cell').filter((cell) => cell.textContent && /\d/.test(cell.textContent))
    expect(cells[0].className).toContain('bg-status-success-bg')
    expect(cells[1].className).toContain('bg-status-error-bg')
  })
})

describe('embed result view totals', () => {
  const definition = { type: 'grouped' as const, fields: [], groupBy: ['region', 'status'], measures: [{ field: 'amount', aggregation: 'sum' as const }], filters: [], sort: [] }
  const rows = [
    { region: 'EU', status: 'open', sum_amount: 2, _level: 0 },
    { region: 'EU', status: null, sum_amount: 2, _level: 1 },
    { region: null, status: null, sum_amount: 2, _level: -1 },
  ]

  it('labels subtotal and grand total rows', () => {
    renderWithProviders(<ReportResultView rows={rows} meta={{ fields: ['region', 'status', 'sum_amount'] }} definition={definition} />)
    expect(screen.getByText('Subtotal')).toBeTruthy()
    expect(screen.getByText('Grand total')).toBeTruthy()
    expect(screen.getByText('Grand total').closest('tr')?.className).toContain('font-medium')
  })

  it('says how many rows a cut table shows', () => {
    renderWithProviders(<ReportResultView rows={rows} meta={{ fields: ['region', 'status', 'sum_amount'] }} definition={definition} maxRows={2} />)
    expect(screen.getByTestId('reports-rows-shown').textContent).toBe('Showing 2 of 3 rows.')
    expect(screen.getByText('Grand total')).toBeTruthy()
  })

  it('keeps the grand total when rows are cut at maxRows', () => {
    expect(visibleRows(rows, 2)).toEqual([rows[0], rows[2]])
    expect(visibleRows(rows, 5)).toEqual(rows)
    expect(visibleRows(rows.slice(0, 2), 1)).toEqual([rows[0]])
  })
})

describe('builder page: show details', () => {
  const REPORT_ID = '22222222-2222-4222-8222-222222222222'
  const REPORT = {
    id: REPORT_ID,
    name: 'Deals by region',
    description: null,
    type: 'grouped',
    datasetId: 'customers.deals',
    folderId: 'f1',
    permission: 'view',
    definition: {
      type: 'grouped',
      fields: ['title'],
      groupBy: ['region'],
      measures: [{ field: 'amount', aggregation: 'sum' }],
      filters: [{ kind: 'relative_date', field: 'created_at', op: 'within', anchor: 'today', offset: -7, unit: 'day' }],
      sort: [],
      showGrandTotal: true,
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
      { key: 'region', labelKey: 'Region', kind: 'text' },
      { key: 'amount', labelKey: 'Amount', kind: 'money' },
      { key: 'title', labelKey: 'Title', kind: 'text' },
      { key: 'created_at', labelKey: 'Created', kind: 'datetime' },
    ],
    joins: [],
    relations: [],
  }

  function runBodies(): Array<Record<string, unknown>> {
    return apiCallMock.mock.calls
      .filter(([url]) => typeof url === 'string' && url.endsWith('/run'))
      .map(([, init]) => JSON.parse(String((init as { body: string }).body)))
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/')
    apiCallMock.mockReset()
    routerReplace.mockReset()
    window.localStorage.clear()
    apiCallMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { granted: ['reports.view'] } }
      if (url.endsWith('/run')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        return {
          ok: true,
          status: 200,
          result: {
            mode: 'sync',
            rows: [
              { region: 'EU', sum_amount: 10, _level: 0 },
              { region: null, sum_amount: 10, _level: -1 },
            ],
            total: 2,
            meta: { fields: ['region', 'sum_amount'] },
            ...(body.details
              ? { details: { rows: [{ _group: 0, id: 'deal-1', title: 'Big deal' }], fields: ['title'], columns: [{ key: 'title', kind: 'text' }], truncated: false, cap: 2000 } }
              : {}),
          },
        }
      }
      if (url.startsWith('/api/reports/reports')) return { ok: true, status: 200, result: { items: [REPORT] } }
      if (url.startsWith('/api/reports/datasets/')) return { ok: true, status: 200, result: DATASET }
      return { ok: false, status: 404, result: null }
    })
  })

  it('"Show details" re-runs with details, lists the records and keeps ?details=1', async () => {
    renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
    // Opening the report runs it once, aggregated.
    const toggle = await screen.findByTestId('reports-show-details-toggle')
    await waitFor(() => expect(runBodies()).toHaveLength(1))
    expect(runBodies()[0].details).toBeUndefined()
    expect(screen.queryByTestId('reports-show-records')).toBeNull()
    fireEvent.click(toggle)
    await screen.findByText('Big deal')
    const bodies = runBodies()
    expect(bodies[bodies.length - 1]).toEqual({ mode: 'sync', tier: 'run', timeZone: expect.any(String), params: {}, details: true })
    expect(routerReplace).toHaveBeenCalledWith(expect.stringContaining('details=1'))
    expect(screen.getAllByTestId('reports-result-detail-row')).toHaveLength(1)
  })
})
