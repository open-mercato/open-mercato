/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import CustomersPeoplePage from '../people/page'

const apiCallMock = jest.fn()
const readDefinitionsMock = jest.fn()
const replaceMock = jest.fn()
const pushMock = jest.fn()
const dataTablePropsCapture: { current: Record<string, unknown> | null } = { current: null }
const mockT = (_key: string, fallback?: string, params?: Record<string, unknown>) => {
  const message = fallback ?? _key
  return Object.entries(params ?? {}).reduce(
    (label, [key, value]) => label.replace(`{${key}}`, String(value)),
    message,
  )
}
let activePathname = '/backend/customers/people'
let activeQuery = 'search=Harborview'
let mockScopeVersion = 1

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

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: Record<string, unknown>) => {
    dataTablePropsCapture.current = props
    return <div data-testid="data-table">{props.activeFilterChips as React.ReactNode}</div>
  },
  withDataTableNamespaces: <T,>(row: T) => row,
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
  },
}), { virtual: true })

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  I18nProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useT: () => mockT,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual<typeof import('@open-mercato/ui/backend/utils/customFieldDefs')>('@open-mercato/ui/backend/utils/customFieldDefs'),
  useCustomFieldDefs: () => ({ data: [], isLoading: false, refetch: jest.fn(async () => ({})) }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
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

jest.mock('../../../components/detail/assignableStaff', () => ({
  ensureCurrentUserFilterOption: (options: unknown[]) => options,
  fetchAssignableStaffMembers: jest.fn(async () => []),
  mapAssignableStaffToFilterOptions: jest.fn(() => []),
}))

jest.mock('../../../lib/assignableStaff', () => ({
  ensureCurrentUserFilterOption: (options: unknown[]) => options,
  fetchCurrentUserName: jest.fn(async () => null),
  fetchAssignableStaffMembers: jest.fn(async () => []),
  mapAssignableStaffToFilterOptions: jest.fn(() => []),
}))

jest.mock('@open-mercato/ui/backend/injection/useRegisteredComponent', () => ({
  useRegisteredComponent: (_componentId: string, fallback: React.ComponentType) => fallback,
}))

jest.mock('../../../components/list/CollectionPreviewCell', () => ({
  CollectionPreviewCell: () => null,
  normalizeCollectionLabels: (values: string[]) => values.filter(Boolean),
}))

function peopleRequestUrls(): URL[] {
  return apiCallMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/api/customers/people?'))
    .map((url) => new URL(url, 'http://test'))
}

const IMPORTED_A = '11111111-1111-4111-8111-111111111111'
const IMPORTED_B = '22222222-2222-4222-8222-222222222222'

describe('people list ids URL param', () => {
  beforeEach(() => {
    activePathname = '/backend/customers/people'
    activeQuery = ''
    dataTablePropsCapture.current = null
    mockScopeVersion = 1
    apiCallMock.mockReset()
    replaceMock.mockReset()
    pushMock.mockReset()
    apiCallMock.mockResolvedValue({
      ok: true,
      result: { items: [], total: 0, page: 1, totalPages: 1 },
      cacheStatus: null,
    })
  })

  it('forwards valid ids to the API, keeps them in the URL and shows a removable chip', async () => {
    activeQuery = `ids=${IMPORTED_A},not-a-uuid,${IMPORTED_B},${IMPORTED_A}`

    renderWithProviders(<CustomersPeoplePage />)

    await waitFor(() => expect(peopleRequestUrls().length).toBeGreaterThan(0))
    expect(peopleRequestUrls()[0].searchParams.get('ids')).toBe(`${IMPORTED_A},${IMPORTED_B}`)

    await waitFor(() => expect(replaceMock).toHaveBeenCalled())
    const mirrored = new URL(String(replaceMock.mock.calls.at(-1)?.[0]), 'http://test')
    expect(mirrored.searchParams.get('ids')).toBe(`${IMPORTED_A},${IMPORTED_B}`)

    const chip = screen.getByTestId('customers-people-ids-filter-chip')
    expect(chip.textContent).toContain('Imported people (2)')
    expect(dataTablePropsCapture.current?.filterAwareEmptyState).toEqual(expect.objectContaining({ active: true }))

    fireEvent.click(screen.getByRole('button', { name: 'Show all people' }))

    await waitFor(() => expect(screen.queryByTestId('customers-people-ids-filter-chip')).toBeNull())
    await waitFor(() => expect(peopleRequestUrls().at(-1)?.searchParams.has('ids')).toBe(false))
    expect(replaceMock).toHaveBeenLastCalledWith('/backend/customers/people', { scroll: false })
    expect(dataTablePropsCapture.current?.filterAwareEmptyState).toEqual(expect.objectContaining({ active: false }))
  })

  it('does not add ids when the URL has none', async () => {
    renderWithProviders(<CustomersPeoplePage />)

    await waitFor(() => expect(peopleRequestUrls().length).toBeGreaterThan(0))
    expect(peopleRequestUrls()[0].searchParams.has('ids')).toBe(false)
    expect(screen.queryByTestId('customers-people-ids-filter-chip')).toBeNull()
  })
})
