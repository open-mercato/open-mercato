/** @jest-environment jsdom */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import CustomersDealsPage from '../page'
import messages from '../../../../i18n/en.json'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../../../lib/dictionaries'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeMultiRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'

type TestRow = { id: string; dealType: string | null }
type TestColumn = {
  accessorKey: string
  cell: (context: { row: { original: TestRow } }) => React.ReactNode
  meta?: { hidden?: boolean; alwaysVisible?: boolean; filterOptions?: Array<{ value: string; label: string }> }
}
type TestTableContext = { tableId: string; title: string; rowCount: number }

const mockReadDealTypes = jest.fn()
const mockReportError = jest.fn()
let mockScopeVersion = 0
let mockSearch = ''
const mockDealListUrls: string[] = []
const mockOptionalUrls: string[] = []
let mockFeatures: string[] | undefined
let mockStaffModule: boolean | null = true
let mockStaffStatus = 200
let mockCapped = false
const mockOptionalHeaders: unknown[] = []
const mockTokens = ['renewal', 'Renewal', 'none', 'Renewal', null]
const captured: { columns: TestColumn[]; injectionContext?: TestTableContext; selectionScopeKey?: string } = { columns: [] }

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => '/backend/customers/deals',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/frontend/useOrganizationScope'),
  useOrganizationScopeVersion: () => mockScopeVersion,
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChromePolicy: () => ({ state: mockFeatures ? 'ready' : 'pending', features: mockFeatures }),
}))
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: () => mockStaffModule }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: <TRecord,>(record: TRecord) => record,
  DataTable: ({ data, columns, injectionContext, selectionScopeKey }: {
    data: TestRow[]
    columns: TestColumn[]
    injectionContext?: TestTableContext
    selectionScopeKey?: string
  }) => {
    captured.columns = columns
    captured.injectionContext = injectionContext
    captured.selectionScopeKey = selectionScopeKey
    const column = columns.find((entry) => entry.accessorKey === 'dealType')
    return data.map((original) => <div data-testid="deal-type-cell" key={original.id}>{column?.cell({ row: { original } })}</div>)
  },
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/customers/deals?')) mockDealListUrls.push(url)
    if (url === '/api/customers/pipelines' || url.startsWith('/api/auth/users?')) {
      mockOptionalUrls.push(url.split('?')[0])
      mockOptionalHeaders.push(init?.headers)
    }
    return {
      ok: true,
      result: {
        items: url.startsWith('/api/customers/deals?') ? mockTokens.map((token, index) => ({ id: String(index), deal_type: token })) : [],
        ...(mockCapped ? { total: 10_000, totalIsCapped: true } : {}),
      },
    }
  },
  readApiResultOrThrow: (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/customers/dictionaries/deal_types?')) return mockReadDealTypes(url)
    if (url.startsWith('/api/staff/team-members/assignable?')) {
      mockOptionalUrls.push(url.split('?')[0])
      mockOptionalHeaders.push(init?.headers)
      if (mockStaffStatus !== 200) return Promise.reject({ status: mockStaffStatus })
    }
    return Promise.resolve({ items: [] })
  },
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => '' }))
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({ useCustomFieldDefs: () => ({ data: [] }) }))
jest.mock('../../../../components/DealsKpiStrip', () => ({ DealsKpiStrip: () => null }))
jest.mock('../pipeline/components/ViewTabsRow', () => ({ ViewTabsRow: () => null }))
jest.mock('../components/ReassignOwnerDialog', () => ({ ReassignOwnerDialog: () => null }))

const items = [
  { id: 'renewal', value: 'renewal', label: 'Contract extension' },
  { id: 'new', value: 'new_business', label: 'First sale' },
]

beforeEach(() => {
  captured.columns = []
  captured.injectionContext = undefined
  captured.selectionScopeKey = undefined
  mockScopeVersion = 0
  mockSearch = ''
  mockDealListUrls.length = 0
  mockOptionalUrls.length = 0
  mockFeatures = undefined
  mockStaffModule = true
  mockOptionalHeaders.length = 0
  mockStaffStatus = 200
  mockCapped = false
  mockReadDealTypes.mockReset()
  mockReportError.mockReset()
})

it.each([
  { staff: true, grants: [], paths: [] },
  { staff: null, grants: ['customers.interactions.manage', 'auth.users.list'], paths: [] },
  { staff: true, grants: ['customers.roles.view'], paths: [] },
  { staff: true, grants: ['customers.pipelines.view', 'customers.interactions.manage'], paths: ['/api/customers/pipelines', '/api/staff/team-members/assignable'] },
  { staff: true, grants: ['customers.roles.view', 'customers.activities.manage'], paths: ['/api/staff/team-members/assignable'] },
  { staff: false, grants: [], paths: [] },
  { staff: false, grants: ['auth.users.list'], paths: ['/api/auth/users'] },
])('loads only permitted optional deal lookups (staff=$staff, grants=$grants)', async ({ staff, grants, paths }) => {
  mockStaffModule = staff
  mockReadDealTypes.mockResolvedValue({ items })
  const { rerender } = renderWithProviders(<CustomersDealsPage />, { dict: messages })
  expect(await screen.findAllByTestId('deal-type-cell')).toHaveLength(mockTokens.length)
  expect(mockOptionalUrls).toEqual([])

  mockFeatures = ['customers.deals.view', ...grants]
  await act(async () => rerender(<CustomersDealsPage />))
  expect([...mockOptionalUrls].sort()).toEqual([...paths].sort())
  for (const headers of mockOptionalHeaders) expect(headers).toMatchObject({ 'x-om-forbidden-redirect': '0' })
})

it.each([
  { status: 404, grants: [], fallback: false },
  { status: 404, grants: ['auth.users.list'], fallback: true },
  { status: 403, grants: ['auth.users.list'], fallback: false },
])('keeps the deals page usable for staff $status with grants $grants', async ({ status, grants, fallback }) => {
  mockFeatures = ['customers.deals.view', 'customers.interactions.manage', ...grants]
  mockStaffStatus = status
  mockCapped = true
  mockReadDealTypes.mockResolvedValue({ items })
  renderWithProviders(<CustomersDealsPage />, { dict: messages })
  expect(await screen.findAllByTestId('deal-type-cell')).toHaveLength(mockTokens.length)
  expect(mockOptionalUrls).toEqual(['/api/staff/team-members/assignable', ...(fallback ? ['/api/auth/users'] : [])])
  for (const headers of mockOptionalHeaders) expect(headers).toMatchObject({ 'x-om-forbidden-redirect': '0' })
  expect(captured.injectionContext?.rowCount).toBe(mockTokens.length)
})

it('gives the table a new selection scope immediately on an organization change', async () => {
  mockReadDealTypes.mockResolvedValue({ items })
  const { rerender } = renderWithProviders(<CustomersDealsPage />, { dict: messages })
  expect(await screen.findAllByTestId('deal-type-cell')).toHaveLength(mockTokens.length)
  expect(captured.selectionScopeKey).toBe('organization:0')

  mockScopeVersion += 1
  await act(async () => rerender(<CustomersDealsPage />))
  expect(captured.selectionScopeKey).toBe('organization:1')
})

it.each([false, true])('offers exact dictionary and row tokens when organization required is %s', async (organizationRequired) => {
  if (organizationRequired) {
    mockReadDealTypes.mockRejectedValue({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
  } else {
    mockReadDealTypes.mockResolvedValue({ items })
  }
  renderWithProviders(<CustomersDealsPage />, { dict: messages })

  const expectedOptions = [
    ...(organizationRequired
      ? [{ value: 'renewal', label: 'renewal (not in list)' }]
      : [{ value: 'renewal', label: 'Contract extension' }, { value: 'new_business', label: 'First sale' }]),
    { value: 'Renewal', label: 'Renewal (not in list)' },
    { value: 'none', label: 'none (not in list)' },
  ]
  await waitFor(() => {
    expect(mockReadDealTypes).toHaveBeenCalled()
    const column = captured.columns[captured.columns.findIndex((entry) => entry.accessorKey === 'status') + 1]
    expect(column).toEqual(expect.objectContaining({
      accessorKey: 'dealType',
      meta: expect.objectContaining({ filterType: 'select', filterKey: 'deal_type', filterOptions: expectedOptions }),
    }))
    expect(column.meta?.hidden).toBeFalsy()
    expect(column.meta?.alwaysVisible).toBeFalsy()
    expect(captured.injectionContext).toMatchObject({
      title: messages['customers.deals.list.title'],
      rowCount: mockTokens.length,
    })
  })
  expect(screen.getAllByTestId('deal-type-cell').map((cell) => cell.textContent)).toEqual([
    organizationRequired ? 'renewal' : 'Contract extension', 'Renewal', 'none', 'Renewal', messages['customers.deals.list.noValue'],
  ])
})

it('ignores a late vocabulary response after switching to all organizations', async () => {
  let finishPreviousScope!: (data: { items: typeof items }) => void
  mockReadDealTypes.mockImplementationOnce(() => new Promise((resolve) => { finishPreviousScope = resolve }))
  mockReadDealTypes.mockRejectedValue({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
  const { rerender } = renderWithProviders(<CustomersDealsPage />, { dict: messages })
  await waitFor(() => expect(mockReadDealTypes).toHaveBeenCalledTimes(1))

  mockScopeVersion = 1
  rerender(<CustomersDealsPage />)
  await waitFor(() => expect(mockReadDealTypes).toHaveBeenCalledTimes(2))
  await act(async () => { finishPreviousScope({ items }) })

  expect(screen.getAllByTestId('deal-type-cell')[0]).toHaveTextContent('renewal')
  expect(screen.queryByText('Contract extension')).toBeNull()
})

it.each([
  ['reports', new Error('Failed to load dictionary entries.'), 1],
  ['does not report', { code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE }, 0],
] as const)('%s a failed vocabulary read and still renders raw tokens', async (_label, failure, reports) => {
  mockReadDealTypes.mockRejectedValue(failure)
  renderWithProviders(<CustomersDealsPage />, { dict: messages })

  await waitFor(() => expect(mockReadDealTypes).toHaveBeenCalled())
  await waitFor(() => expect(screen.getAllByTestId('deal-type-cell')[0]).toHaveTextContent('renewal'))
  expect(mockReportError).toHaveBeenCalledTimes(reports)
  if (reports) {
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.deals_list_dictionary_failed' })
  }
})

it('keeps reloaded exclusions and a literal JSON-looking token selectable and sends the literal unchanged', async () => {
  mockReadDealTypes.mockResolvedValue({ items })
  mockSearch = new URLSearchParams(serializeTree(makeMultiRuleTree([
    { field: 'deal_type', operator: 'is_none_of', value: ['retired_a', 'retired_b'] },
    { field: 'deal_type', operator: 'is_not', value: '[ "renewal" ]' },
  ]))).toString()
  renderWithProviders(<CustomersDealsPage />, { dict: messages })

  await waitFor(() => {
    const column = captured.columns.find((entry) => entry.accessorKey === 'dealType')
    expect(column?.meta?.filterOptions).toEqual(expect.arrayContaining([
      { value: 'retired_a', label: 'retired_a (not in list)' },
      { value: 'retired_b', label: 'retired_b (not in list)' },
      { value: '[ "renewal" ]', label: '[ "renewal" ] (not in list)' },
    ]))
  })
  const listQuery = new URLSearchParams(mockDealListUrls[mockDealListUrls.length - 1].split('?')[1])
  expect([...listQuery.values()]).toEqual(expect.arrayContaining(['[ "renewal" ]', JSON.stringify(['retired_a', 'retired_b'])]))
})
