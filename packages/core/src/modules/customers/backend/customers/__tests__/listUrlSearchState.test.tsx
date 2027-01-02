/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import CustomersPeoplePage from '../people/page'
import CustomersCompaniesPage from '../companies/page'
import CustomersDealsPage from '../deals/page'
import polishMessages from '../../../i18n/pl.json'
import type { CustomFieldDefDto } from '@open-mercato/ui/backend/utils/customFieldDefs'
import ProductsDataTable from '@open-mercato/core/modules/catalog/components/products/ProductsDataTable'
import { QueryClient } from '@tanstack/react-query'

const apiCallMock = jest.fn()
const readDefinitionsMock = jest.fn()
const replaceMock = jest.fn()
const pushMock = jest.fn()
const dataTablePropsCapture: { current: Record<string, unknown> | null } = { current: null }
let mockMessages: Record<string, string> = {}
const mockT = (_key: string, fallback?: string, params?: Record<string, unknown>) => {
  const message = mockMessages[_key] ?? fallback ?? _key
  return Object.entries(params ?? {}).reduce(
    (label, [key, value]) => label.replace(`{${key}}`, String(value)),
    message,
  )
}
let activePathname = '/backend/customers/people'
let activeQuery = 'search=Harborview'
let mockCustomFieldDefs: CustomFieldDefDto[] = []
let mockCustomFieldDefsLoading = false
let mockUseRealCustomFields = false
let mockScopeVersion = 1
let mockProductEvent: (() => void) | undefined
const columnSnapshots: string[][] = []
const mockTableRender = jest.fn<void, [Record<string, unknown>]>()

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, push: pushMock }),
  usePathname: () => activePathname,
  useSearchParams: () => new URLSearchParams(activeQuery),
}))

jest.mock('@open-mercato/core/modules/customers/extension-points', () => ({
  extensionPoints: {
    hosts: {
      peopleTable: { tableId: 'customers.people.list' },
      companiesTable: { tableId: 'customers.companies.list' },
      dealsTable: { tableId: 'customers.deals.list' },
    },
  },
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => {
  const DataTable = (props: Record<string, unknown>) => {
    mockTableRender(props)
    dataTablePropsCapture.current = props
    columnSnapshots.push((props.columns as Array<{ accessorKey?: string; id?: string }>).map((column) => column.accessorKey ?? column.id ?? ''))
    return <div data-testid="data-table" />
  }
  return {
    DataTable,
    DataTableWithFieldDefinitions: DataTable,
    withDataTableNamespaces: <T,>(row: T) => row,
  }
})

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children }: React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: (url: string) => url.startsWith('/api/entities/definitions?') ? readDefinitionsMock(url) : Promise.resolve({ items: [] }),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  buildCrudExportUrl: jest.fn(() => '/export'),
}))

jest.mock('@open-mercato/ui/backend/utils/bulkDelete', () => ({
  groupBulkDeleteFailures: jest.fn(() => []),
  runBulkDelete: jest.fn(async () => ({ succeeded: [], failures: [] })),
}))

jest.mock('@open-mercato/ui/backend/operations/store', () => ({
  coalesceLastOperations: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_entity: 'customers.customer_entity',
      customer_person_profile: 'customers.customer_person_profile',
      customer_company_profile: 'customers.customer_company_profile',
      customer_deal: 'customers.customer_deal',
    },
    catalog: { catalog_product: 'catalog.catalog_product' },
  },
}), { virtual: true })

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  I18nProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useT: () => mockT,
  useOptionalT: () => mockT,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChrome: () => ({
    payload: { grantedFeatures: ['customers.people.manage', 'customers.companies.manage'] },
  }),
  useCurrentOrganization: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/ui/backend/utils/customFieldDefs')>('@open-mercato/ui/backend/utils/customFieldDefs')
  return {
    ...actual,
    useCustomFieldDefs: (...args: Parameters<typeof actual.useCustomFieldDefs>) => mockUseRealCustomFields
      ? actual.useCustomFieldDefs(...args)
      : { data: mockCustomFieldDefs, isLoading: mockCustomFieldDefsLoading, refetch: jest.fn(async () => ({})) },
    useCustomFieldDefinitionsPayload: (...args: Parameters<typeof actual.useCustomFieldDefinitionsPayload>) => mockUseRealCustomFields
      ? actual.useCustomFieldDefinitionsPayload(...args)
      : { data: { items: mockCustomFieldDefs }, isLoading: mockCustomFieldDefsLoading, refetch: jest.fn(async () => ({})) },
  }
})

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: (_event: string, handler: () => void) => { mockProductEvent = handler },
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldColumns', () => ({
  mapCustomFieldKindToFilterType: jest.fn(() => 'text'),
  normalizeCustomFieldFilterOptions: jest.fn(() => []),
  supportsCustomFieldColumn: jest.fn(() => true),
  applyCustomFieldVisibility: jest.requireActual<typeof import('@open-mercato/ui/backend/utils/customFieldColumns')>('@open-mercato/ui/backend/utils/customFieldColumns').applyCustomFieldVisibility,
}))

jest.mock('@open-mercato/ui/backend/utils/useAutoDiscoveredFields', () => ({
  useAutoDiscoveredFields: () => ({ advancedFilterFields: [] }),
}))

jest.mock('@open-mercato/ui/backend/hooks/useAdvancedFilter', () => ({
  useAdvancedFilterTree: ({ initial }: { initial: { root: { children: unknown[] } } }) => ({
    tree: initial,
    appliedTree: initial,
    setTree: jest.fn(),
    replaceTree: jest.fn(),
    flush: jest.fn(),
    clear: jest.fn(),
    dispatch: jest.fn(),
    pendingErrors: [],
  }),
}))

jest.mock('@open-mercato/ui/backend/filters/AdvancedFilterPanel', () => ({
  AdvancedFilterPanel: () => null,
}))

jest.mock('@open-mercato/ui/backend/filters/ActiveFilterChips', () => ({
  ActiveFilterChips: () => null,
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'user-1',
}))

jest.mock('../../../lib/dictionaries', () => ({
  DictionaryValue: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</>,
  createEmptyCustomerDictionaryMaps: () => ({
    statuses: {},
    sources: {},
    'lifecycle-stages': {},
  }),
  renderDictionaryColor: () => null,
  renderDictionaryIcon: () => null,
}))

jest.mock('../../../components/detail/hooks/useCustomerDictionary', () => ({
  invalidateCustomerDictionary: jest.fn(async () => {}),
  ensureCustomerDictionary: jest.fn(async () => ({ map: {}, entries: [] })),
}))

jest.mock('@open-mercato/core/modules/customers/lib/assignableStaff', () => ({
  ensureCurrentUserFilterOption: (options: unknown[]) => options,
  fetchCurrentUserName: jest.fn(async () => null),
  fetchAssignableStaffMembers: jest.fn(async () => []),
  mapAssignableStaffToFilterOptions: jest.fn(() => []),
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_componentId: string, fallback: React.ComponentType) => fallback,
}))

jest.mock('../deals/pipeline/components/ViewTabsRow', () => ({
  ViewTabsRow: () => null,
  VIEW_TABS_ROW_COMPONENT_ID: 'customers.deals.view-tabs',
}))

jest.mock('../../../components/DealsKpiStrip', () => ({
  DealsKpiStrip: () => null,
}))

jest.mock('../deals/components/ReassignOwnerDialog', () => ({
  ReassignOwnerDialog: () => null,
}))

jest.mock('../../../components/list/CollectionPreviewCell', () => ({
  CollectionPreviewCell: () => null,
  normalizeCollectionLabels: (values: string[]) => values.filter(Boolean),
}))

function findRequestedUrl(prefix: string): string {
  return String(apiCallMock.mock.calls.find(([url]) => String(url).startsWith(prefix))?.[0] ?? '')
}

describe('customer list URL search state', () => {
  beforeEach(() => {
    activePathname = '/backend/customers/people'
    activeQuery = 'search=Harborview'
    dataTablePropsCapture.current = null
    mockCustomFieldDefs = []
    mockCustomFieldDefsLoading = false
    mockMessages = {}
    mockUseRealCustomFields = false
    mockScopeVersion = 1
    mockProductEvent = undefined
    columnSnapshots.length = 0
    mockTableRender.mockClear()
    readDefinitionsMock.mockReset()
    apiCallMock.mockReset()
    replaceMock.mockReset()
    pushMock.mockReset()
    jest.mocked(flash).mockClear()
    apiCallMock.mockResolvedValue({
      ok: true,
      result: { items: [], total: 0, page: 1, totalPages: 1 },
      cacheStatus: null,
    })
  })

  it.each([
    ['people', CustomersPeoplePage],
    ['companies', CustomersCompaniesPage],
    ['deals', CustomersDealsPage],
  ] as const)('preserves all three last contacted states in the optional %s column', async (listName, ListPage) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = ''
    const contactedAt = '2026-03-16T12:00:00.000Z'
    const items = [
      { id: 'visible', last_contacted_at: contactedAt },
      { id: 'empty', last_contacted_at: null },
      { id: 'denied' },
    ]
    apiCallMock.mockResolvedValue({
      ok: true,
      result: { items, total: items.length, totalPages: 1 },
      cacheStatus: null,
    })
    renderWithProviders(<ListPage />)
    await waitFor(() => expect(dataTablePropsCapture.current?.data).toHaveLength(items.length))
    const rows = dataTablePropsCapture.current?.data as Record<string, unknown>[]
    const columns = dataTablePropsCapture.current?.columns as Array<{
      accessorKey?: string
      cell: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode
    }>
    const column = columns.find((candidate) => candidate.accessorKey === 'last_contacted_at')
    expect(column).toMatchObject({
      header: 'Last contacted',
      enableSorting: false,
      meta: { hidden: true, filterable: false },
    })
    expect(rows[2]).not.toHaveProperty('last_contacted_at')
    const cells = rows.map((original) => render(<>{column?.cell({ row: { original } })}</>).container.textContent)
    expect(cells).toEqual([
      new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(contactedAt)),
      '—',
      '',
    ])
  })

  it.each([
    ['people', CustomersPeoplePage],
    ['companies', CustomersCompaniesPage],
  ] as const)('localizes a failed %s refresh and keeps the list available for retry', async (listName, ListPage) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = ''
    mockMessages = polishMessages
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      result: { items: [{ id: 'customer-1', display_name: 'Customer one' }], total: 1, totalPages: 1 },
    })
    renderWithProviders(<ListPage />)
    const originalRows = [expect.objectContaining({ id: 'customer-1' })]
    await waitFor(() => expect(dataTablePropsCapture.current?.data).toEqual(originalRows))

    apiCallMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await act(async () => {
      const refresh = dataTablePropsCapture.current?.refreshButton as { onRefresh: () => void }
      refresh.onRefresh()
    })

    expect(flash).toHaveBeenCalledTimes(1)
    expect(flash).toHaveBeenCalledWith(polishMessages[`customers.${listName}.list.error.load`], 'error')
    expect(dataTablePropsCapture.current?.data).toEqual(originalRows)
    expect(dataTablePropsCapture.current?.isLoading).toBe(false)
    expect(dataTablePropsCapture.current?.error).toBe(polishMessages[`customers.${listName}.list.error.load`])

    apiCallMock.mockResolvedValueOnce({
      ok: true,
      result: { items: [{ id: 'customer-2', display_name: 'Customer two' }], total: 1, totalPages: 1 },
    })
    await act(async () => {
      const refresh = dataTablePropsCapture.current?.refreshButton as { onRefresh: () => void }
      refresh.onRefresh()
    })

    expect(dataTablePropsCapture.current?.data).toEqual([expect.objectContaining({ id: 'customer-2' })])
    expect(flash).toHaveBeenCalledTimes(1)
    expect(dataTablePropsCapture.current?.error).toBeNull()
  })

  it.each([
    ['people', CustomersPeoplePage],
    ['companies', CustomersCompaniesPage],
  ] as const)('preserves the server message when access to the %s list is refused', async (listName, ListPage) => {
    activePathname = `/backend/customers/${listName}`
    const refusal = new ForbiddenError('Access to this list is restricted')
    apiCallMock.mockRejectedValueOnce(refusal)

    renderWithProviders(<ListPage />)

    await waitFor(() => expect(flash).toHaveBeenCalledWith(refusal.message, 'error'))
    expect(dataTablePropsCapture.current?.error).toBe(refusal.message)
  })

  it.each([
    ['people', CustomersPeoplePage],
    ['companies', CustomersCompaniesPage],
    ['deals', CustomersDealsPage],
    ['products', ProductsDataTable],
  ] as const)('retains %s custom columns throughout a pending definitions refresh', async (_listName, ListPage) => {
    mockUseRealCustomFields = true
    readDefinitionsMock.mockResolvedValueOnce({ items: [{ key: 'priority', kind: 'text', label: 'Priority' }] })
    let finishRefresh!: (value: { items: CustomFieldDefDto[] }) => void
    readDefinitionsMock.mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve }))
    renderWithProviders(<ListPage />)
    await waitFor(() => expect(columnSnapshots.at(-1)).toContain('cf_priority'))
    columnSnapshots.length = 0

    await act(async () => {
      const refresh = dataTablePropsCapture.current?.refreshButton as { onRefresh: () => void }
      refresh.onRefresh()
    })
    await waitFor(() => expect(readDefinitionsMock).toHaveBeenCalledTimes(2))
    expect(columnSnapshots.length).toBeGreaterThan(0)
    expect(columnSnapshots.every((columns) => columns.includes('cf_priority'))).toBe(true)

    await act(async () => { finishRefresh({ items: [{ key: 'priority', kind: 'text', label: 'Updated priority' }] }) })
    await waitFor(() => expect(dataTablePropsCapture.current?.columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ accessorKey: 'cf_priority', header: 'Updated priority' }),
    ])))
  })

  it('hides previous rows immediately on scope changes and ignores late responses', async () => {
    mockCustomFieldDefsLoading = true
    let finishPreviousRequest!: (response: unknown) => void
    apiCallMock.mockImplementation(async (url: string) => {
      if (!url.startsWith('/api/customers/companies?')) return { ok: true, result: {} }
      if (mockScopeVersion === 1) return { ok: true, result: { items: [{ id: 'previous-company' }], total: 17 } }
      if (mockScopeVersion === 2) return new Promise((resolve) => { finishPreviousRequest = resolve })
      return { ok: false, result: { error: 'Current list unavailable' } }
    })
    const view = renderWithProviders(<CustomersCompaniesPage />)
    await waitFor(() => expect(dataTablePropsCapture.current?.data).toEqual([expect.objectContaining({ id: 'previous-company' })]))
    mockTableRender.mockClear()
    mockScopeVersion = 2
    view.rerender(<CustomersCompaniesPage />)
    expect(mockTableRender.mock.calls[0]?.[0]).toMatchObject({ isLoading: true, data: [], error: null, pagination: { total: 0 } })
    mockScopeVersion = 3
    view.rerender(<CustomersCompaniesPage />)
    await waitFor(() => expect(dataTablePropsCapture.current).toMatchObject({ isLoading: false, data: [], error: 'Current list unavailable' }))
    await act(async () => finishPreviousRequest({ ok: true, result: { items: [{ id: 'outdated-company' }] } }))
    expect(dataTablePropsCapture.current).toMatchObject({ data: [], error: 'Current list unavailable' })
    mockTableRender.mockClear()
    mockScopeVersion = 4
    view.rerender(<CustomersCompaniesPage />)
    expect(mockTableRender.mock.calls[0]?.[0]).toMatchObject({ isLoading: true, data: [], error: null })
    await waitFor(() => expect(dataTablePropsCapture.current?.isLoading).toBe(false))
  })

  it('does not reuse the previous scope definitions while a different scope loads', async () => {
    mockUseRealCustomFields = true
    readDefinitionsMock.mockResolvedValueOnce({ items: [{ key: 'private_scope_one', kind: 'text', label: 'Scope one' }] })
    let finishScopeChange!: (value: { items: CustomFieldDefDto[] }) => void
    readDefinitionsMock.mockImplementationOnce(() => new Promise((resolve) => { finishScopeChange = resolve }))
    const { rerender } = renderWithProviders(<CustomersCompaniesPage />)
    await waitFor(() => expect(columnSnapshots.at(-1)).toContain('cf_private_scope_one'))

    mockScopeVersion = 2
    rerender(<CustomersCompaniesPage />)
    await waitFor(() => expect(readDefinitionsMock).toHaveBeenCalledTimes(2))
    expect(columnSnapshots.at(-1)).not.toContain('cf_private_scope_one')
    expect(dataTablePropsCapture.current?.isLoading).toBe(false)
    await act(async () => { finishScopeChange({ items: [{ key: 'scope_two', kind: 'text', label: 'Scope two' }] }) })
    await waitFor(() => expect(columnSnapshots.at(-1)).toContain('cf_scope_two'))
  })

  it('retains product columns when a product event refreshes rows', async () => {
    mockUseRealCustomFields = true
    readDefinitionsMock.mockResolvedValueOnce({ items: [{ key: 'priority', kind: 'text', label: 'Priority' }] })
    readDefinitionsMock.mockImplementationOnce(() => new Promise(() => {}))
    renderWithProviders(<ProductsDataTable />)
    await waitFor(() => expect(columnSnapshots.at(-1)).toContain('cf_priority'))
    columnSnapshots.length = 0

    await act(async () => { mockProductEvent?.() })
    expect(columnSnapshots.length).toBeGreaterThan(0)
    expect(columnSnapshots.every((columns) => columns.includes('cf_priority'))).toBe(true)
    expect(readDefinitionsMock).toHaveBeenCalledTimes(1)
  })

  it('retains established columns when refreshing definitions fails', async () => {
    mockUseRealCustomFields = true
    readDefinitionsMock.mockResolvedValueOnce({ items: [{ key: 'priority', kind: 'text', label: 'Priority' }] })
    readDefinitionsMock.mockRejectedValueOnce(new Error('Definitions unavailable'))
    renderWithProviders(<CustomersCompaniesPage />, {
      queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    })
    await waitFor(() => expect(columnSnapshots.at(-1)).toContain('cf_priority'))
    columnSnapshots.length = 0

    await act(async () => {
      const refresh = dataTablePropsCapture.current?.refreshButton as { onRefresh: () => void }
      refresh.onRefresh()
    })
    await waitFor(() => expect(readDefinitionsMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(dataTablePropsCapture.current?.isLoading).toBe(false))
    expect(columnSnapshots.every((columns) => columns.includes('cf_priority'))).toBe(true)
  })

  it('hydrates the people list search from the URL before loading data', async () => {
    renderWithProviders(<CustomersPeoplePage />)

    await waitFor(() => {
      expect(findRequestedUrl('/api/customers/people?')).toBeTruthy()
    })

    const requestedUrl = findRequestedUrl('/api/customers/people?')
    expect(new URL(requestedUrl, 'http://test').searchParams.get('search')).toBe('Harborview')
    expect(dataTablePropsCapture.current?.searchValue).toBe('Harborview')
    expect(replaceMock).not.toHaveBeenCalledWith('/backend/customers/people', expect.anything())
  })

  it('hydrates the companies list search from the URL before loading data', async () => {
    activePathname = '/backend/customers/companies'
    renderWithProviders(<CustomersCompaniesPage />)

    await waitFor(() => {
      expect(findRequestedUrl('/api/customers/companies?')).toBeTruthy()
    })

    const requestedUrl = findRequestedUrl('/api/customers/companies?')
    expect(new URL(requestedUrl, 'http://test').searchParams.get('search')).toBe('Harborview')
    expect(dataTablePropsCapture.current?.searchValue).toBe('Harborview')
    expect(replaceMock).not.toHaveBeenCalledWith('/backend/customers/companies', expect.anything())
  })

  it.each([
    ['people', CustomersPeoplePage],
    ['companies', CustomersCompaniesPage],
  ] as const)('shows a failed initial %s response and clears it after retry', async (listName, ListPage) => {
    activePathname = `/backend/customers/${listName}`
    const message = 'List temporarily unavailable'
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 503, result: { error: message } })

    renderWithProviders(<ListPage />)

    await waitFor(() => expect(dataTablePropsCapture.current?.error).toBe(message))
    expect(dataTablePropsCapture.current?.data).toEqual([])
    expect(dataTablePropsCapture.current?.isLoading).toBe(false)

    await act(async () => {
      const refresh = dataTablePropsCapture.current?.refreshButton as { onRefresh: () => void }
      refresh.onRefresh()
    })

    expect(dataTablePropsCapture.current?.error).toBeNull()
    expect(dataTablePropsCapture.current?.isLoading).toBe(false)
  })

  it.each([
    ['people', CustomersPeoplePage, true],
    ['companies', CustomersCompaniesPage, false],
    ['deals', CustomersDealsPage, true],
    ['products', ProductsDataTable, true],
  ] as const)('hydrates %s custom columns with the expected initial loading state', async (listName, CustomersListPage, loadingUntilDefinitions) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = ''
    mockCustomFieldDefsLoading = true
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        items: [{ id: 'customer-1', display_name: 'Customer one', title: 'Customer one' }],
        total: 1,
        totalPages: 1,
      },
      cacheStatus: null,
    })
    const { rerender } = renderWithProviders(<CustomersListPage />)

    await waitFor(() => expect(dataTablePropsCapture.current?.data).toEqual([
      expect.objectContaining({ id: 'customer-1' }),
    ]))
    expect(dataTablePropsCapture.current?.isLoading).toBe(loadingUntilDefinitions)

    mockCustomFieldDefs = [{ key: 'priority', kind: 'text', label: 'Priority' }]
    mockCustomFieldDefsLoading = false
    rerender(<CustomersListPage />)

    await waitFor(() => expect(dataTablePropsCapture.current?.isLoading).toBe(false))
    expect(dataTablePropsCapture.current?.columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ accessorKey: 'cf_priority' }),
    ]))
  })

  it.each([
    ['people', CustomersPeoplePage, '/api/customers/people?'],
    ['companies', CustomersCompaniesPage, '/api/customers/companies?'],
  ] as const)('UI-14 (#11096): restores page, sort, search, and filters on %s mount without stripping URL params', async (listName, ListPage, apiPrefix) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = 'search=Mercato&page=3&sortField=primaryEmail&sortDir=desc'

    renderWithProviders(<ListPage />)

    await waitFor(() => {
      expect(findRequestedUrl(apiPrefix)).toBeTruthy()
    })

    const requested = new URL(findRequestedUrl(apiPrefix)!, 'http://test').searchParams
    expect(requested.get('page')).toBe('3')
    expect(requested.get('sortField')).toBe('primaryEmail')
    expect(requested.get('sortDir')).toBe('desc')
    expect(requested.get('search')).toBe('Mercato')
    expect(dataTablePropsCapture.current?.sorting).toEqual([{ id: 'email', desc: true }])
    expect((dataTablePropsCapture.current?.pagination as { page: number }).page).toBe(3)
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it.each([
    ['people', CustomersPeoplePage, '/api/customers/people?'],
    ['companies', CustomersCompaniesPage, '/api/customers/companies?'],
  ] as const)('UI-14 (#11096): normalizes malformed page and sort URL parameters safely on %s', async (listName, ListPage, apiPrefix) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = 'search=Mercato&page=0&sortField=unsupportedField&sortDir=sideways'

    renderWithProviders(<ListPage />)

    await waitFor(() => {
      expect(findRequestedUrl(apiPrefix)).toBeTruthy()
    })

    const requested = new URL(findRequestedUrl(apiPrefix)!, 'http://test').searchParams
    expect(requested.get('page')).toBe('1')
    expect(requested.get('sortField')).toBeNull()
    expect(requested.get('sortDir')).toBeNull()
    expect(requested.get('search')).toBe('Mercato')
    expect(dataTablePropsCapture.current?.sorting).toEqual([])
    expect((dataTablePropsCapture.current?.pagination as { page: number }).page).toBe(1)
  })

  it.each([
    ['people', CustomersPeoplePage, ['firstName', 'lastName', 'ownerUserId', 'description']],
    ['companies', CustomersCompaniesPage, ['phone', 'ownerUserId', 'legalName', 'taxId', 'description']],
  ] as const)('UI-13: disables sorting on unsupported %s headers while keeping server-supported headers sortable', async (listName, ListPage, unsupportedIds) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = ''

    renderWithProviders(<ListPage />)

    await waitFor(() => {
      expect(dataTablePropsCapture.current?.columns).toBeTruthy()
    })

    const cols = dataTablePropsCapture.current?.columns as Array<{ accessorKey?: string; id?: string; enableSorting?: boolean }>
    const byId = new Map(cols.map((col) => [col.accessorKey ?? col.id ?? '', col]))
    for (const supported of ['name', 'email', 'status', 'lifecycleStage', 'source', 'nextInteractionAt', 'createdAt']) {
      expect(byId.get(supported)?.enableSorting).toBe(true)
    }
    for (const unsupported of unsupportedIds) {
      expect(byId.get(unsupported)?.enableSorting).toBe(false)
    }
  })

  it.each([
    ['people', CustomersPeoplePage],
    ['companies', CustomersCompaniesPage],
  ] as const)('UI-10: returns structured succeeded/failed IDs on partial bulk delete in %s', async (listName, ListPage) => {
    const bulkDeleteModule = jest.requireMock('@open-mercato/ui/backend/utils/bulkDelete') as {
      runBulkDelete: jest.Mock
      groupBulkDeleteFailures: jest.Mock
    }
    bulkDeleteModule.runBulkDelete.mockResolvedValueOnce({
      succeeded: [{ id: 'row-1', name: 'Row 1' }],
      failures: [{ id: 'row-2', message: 'Cannot delete' }],
    })
    bulkDeleteModule.groupBulkDeleteFailures.mockReturnValueOnce([
      { count: 1, sampleMessage: 'Cannot delete' },
    ])
    activePathname = `/backend/customers/${listName}`
    activeQuery = ''

    renderWithProviders(<ListPage />)

    await waitFor(() => {
      expect(dataTablePropsCapture.current?.bulkActions).toBeTruthy()
    })

    const bulkActions = dataTablePropsCapture.current?.bulkActions as Array<{
      id: string
      onExecute: (rows: Array<{ id: string; name: string }>) => Promise<unknown>
    }>
    const deleteAction = bulkActions.find((action) => action.id === 'delete')!
    const outcome = await act(async () => deleteAction.onExecute([
      { id: 'row-1', name: 'Row 1' },
      { id: 'row-2', name: 'Row 2' },
    ]))

    expect(outcome).toEqual({
      ok: false,
      succeededIds: ['row-1'],
      failedIds: ['row-2'],
      failures: [{ id: 'row-2', message: 'Cannot delete' }],
      suppressFlash: true,
    })
  })

  it.each([
    ['people', CustomersPeoplePage, '/api/customers/people?'],
    ['companies', CustomersCompaniesPage, '/api/customers/companies?'],
  ] as const)('UI-14 (#12621): clamps an out-of-range URL page to the last valid page on %s', async (listName, ListPage, apiPrefix) => {
    activePathname = `/backend/customers/${listName}`
    activeQuery = 'page=999'
    apiCallMock
      .mockResolvedValueOnce({
        ok: true,
        result: { items: [], total: 57, page: 999, totalPages: 3 },
        cacheStatus: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { items: [{ id: 'row-last', display_name: 'Last Page Row' }], total: 57, page: 3, totalPages: 3 },
        cacheStatus: null,
      })

    renderWithProviders(<ListPage />)

    await waitFor(() => {
      expect(dataTablePropsCapture.current?.data).toEqual([
        expect.objectContaining({ id: 'row-last', name: 'Last Page Row' }),
      ])
    })

    const requestedPages = apiCallMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.startsWith(apiPrefix))
      .map((url) => new URL(url, 'http://test').searchParams.get('page'))
    expect(requestedPages).toEqual(['999', '3'])
    expect((dataTablePropsCapture.current?.pagination as { page: number }).page).toBe(3)
    expect(replaceMock).toHaveBeenCalledWith(`/backend/customers/${listName}?page=3`, { scroll: false })
  })
})
