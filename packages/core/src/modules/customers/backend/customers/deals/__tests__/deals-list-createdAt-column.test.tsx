/**
 * @jest-environment jsdom
 *
 * Regression coverage for the Deals list "Created" column:
 * `created_at` is stored and returned by the API, and `sortFieldMap.createdAt`
 * already maps it to `created_at` server-side. This test exercises the list
 * page's own wiring — the column header, the `created_at` -> `createdAt`
 * mapping in `mapDeal()`, and the click-to-sort affordance.
 */

import * as React from 'react'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../../../../i18n/en.json'
import CustomersDealsPage from '../page'

let searchParams = new URLSearchParams('')

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/customers/deals',
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => searchParams,
}))

jest.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: { count: number }) => {
    const size = 48
    const items = Array.from({ length: opts.count }, (_, index) => ({
      index,
      key: index,
      start: index * size,
      end: (index + 1) * size,
      size,
    }))
    return {
      getVirtualItems: () => items,
      getTotalSize: () => opts.count * size,
    }
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => {
  const apiCallMock = jest.fn<Promise<{ ok: boolean; status: number; result: unknown; response: unknown; cacheStatus: unknown }>, unknown[]>(async () => ({
    ok: true,
    status: 200,
    result: { items: [] },
    response: {},
    cacheStatus: null,
  }))
  return {
    apiCall: apiCallMock,
    apiCallOrThrow: jest.fn(async (...args: unknown[]) => apiCallMock(...args)),
    readApiResultOrThrow: jest.fn(async (...args: unknown[]) => {
      const call = await apiCallMock(...args)
      return call.result
    }),
    withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
  }
})

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefs: () => ({ data: [] }),
  useCustomFieldDefinitionsPayload: () => ({ data: { items: [], fieldsets: [] } }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('../../../../components/DealsKpiStrip', () => ({
  DealsKpiStrip: () => null,
}))

jest.mock('../../../../components/detail/hooks/useCustomerDictionary', () => ({
  ensureCustomerDictionary: jest.fn(async () => ({ map: {} })),
  invalidateCustomerDictionary: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/core/modules/customers/lib/assignableStaff', () => ({
  fetchAssignableStaffMembers: jest.fn(async () => []),
  mapAssignableStaffToFilterOptions: jest.fn(() => []),
  ensureCurrentUserFilterOption: jest.fn((options: unknown[]) => options),
}))

const dict = en as Record<string, string>

const DEAL_ID = '11111111-1111-4111-8111-111111111111'
const CREATED_AT = '2026-01-05T10:00:00.000Z'
const UPDATED_AT = '2026-02-10T10:00:00.000Z'
const EXPECTED_CLOSE_AT = '2026-03-20T10:00:00.000Z'
const LAST_CONTACTED_AT = '2026-03-16T12:00:00.000Z'

function mockDealsRoutes(withColumnChooser = false) {
  ;(apiCall as jest.Mock).mockImplementation(async (input: unknown) => {
    const url = typeof input === 'string' ? input : String(input)
    if (url.startsWith('/api/customers/deals?') || url === '/api/customers/deals') {
      return {
        ok: true,
        status: 200,
        result: {
          items: [
            {
              id: DEAL_ID,
              title: 'Acme renewal',
              status: 'open',
              created_at: CREATED_AT,
              updated_at: UPDATED_AT,
              expected_close_at: EXPECTED_CLOSE_AT,
              last_contacted_at: LAST_CONTACTED_AT,
            },
          ],
          total: 1,
          totalPages: 1,
        },
        response: {},
        cacheStatus: null,
      }
    }
    if (withColumnChooser && url === '/api/auth/feature-check') {
      return { ok: true, status: 200, result: { granted: ['perspectives.use'] }, response: {}, cacheStatus: null }
    }
    if (url.startsWith('/api/perspectives/')) {
      return { ok: false, status: 404, result: null, response: {}, cacheStatus: null }
    }
    return { ok: true, status: 200, result: { items: [] }, response: {}, cacheStatus: null }
  })
}

function findCreatedHeaderButton() {
  return screen.getByRole('button', { name: /^created$/i })
}

beforeEach(() => {
  jest.clearAllMocks()
  searchParams = new URLSearchParams('')
  mockDealsRoutes()
})

it('reveals Last contacted through the column chooser without enabling sorting', async () => {
  mockDealsRoutes(true)
  renderWithProviders(<CustomersDealsPage />, { dict })
  await screen.findByText('Acme renewal')
  const expectedDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(LAST_CONTACTED_AT))
  expect(screen.queryByText('Last contacted')).not.toBeInTheDocument()
  expect(screen.queryByText(expectedDate)).not.toBeInTheDocument()
  fireEvent.click(await screen.findByTestId('data-table-open-views-sidebar'))
  fireEvent.click(await screen.findByRole('button', { name: 'Dates' }))
  fireEvent.click(await screen.findByText('Last contacted'))
  expect((await screen.findByText(expectedDate)).closest('td')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Last contacted' })).not.toBeInTheDocument()
})

describe('Deals list — the Created column', () => {
  it('renders the localized header and the formatted creation date', async () => {
    renderWithProviders(<CustomersDealsPage />, { dict })

    await screen.findByText('Acme renewal')

    expect(findCreatedHeaderButton()).toBeInTheDocument()

    const expectedCreatedLabel = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(CREATED_AT))
    const cell = screen.getByText(expectedCreatedLabel)
    expect(cell.closest('td')).toBeTruthy()
  })

  it('formats the creation date using the active UI locale', async () => {
    renderWithProviders(<CustomersDealsPage />, { locale: 'pl', dict })

    await screen.findByText('Acme renewal')

    const expectedPlLabel = new Intl.DateTimeFormat('pl', { dateStyle: 'medium' }).format(new Date(CREATED_AT))
    const cell = screen.getByText(expectedPlLabel)
    expect(cell.closest('td')).toBeTruthy()
  })

  it('is wired into sorting: clicking the header re-fetches the list sorted by createdAt', async () => {
    renderWithProviders(<CustomersDealsPage />, { dict })

    await screen.findByText('Acme renewal')
    const callsBefore = (apiCall as jest.Mock).mock.calls.length

    fireEvent.click(findCreatedHeaderButton())

    await waitFor(() => {
      expect((apiCall as jest.Mock).mock.calls.length).toBeGreaterThan(callsBefore)
    })

    const sortedCall = (apiCall as jest.Mock).mock.calls
      .map(([url]) => String(url))
      .reverse()
      .find((url) => url.startsWith('/api/customers/deals?'))
    expect(sortedCall).toBeTruthy()

    const params = new URLSearchParams(sortedCall!.split('?')[1])
    expect(params.get('sort')).toBe('createdAt')
    expect(params.get('order')).toBe('asc')
  })

  it('expands date-only created_at between ranges into full-day timestamps when fetching deals', async () => {
    const { deserializeTree, serializeTree } = await import('@open-mercato/shared/lib/query/advanced-filter')
    const { makeRuleTree } = await import('@open-mercato/shared/lib/query/advanced-filter-tree')
    const { expandCreatedAtDayRules } = await import('../../../../lib/createdAtDayFilter')
    const { getUserTimeZone } = await import('../../../../lib/localDay')
    const tree = makeRuleTree({ field: 'created_at', operator: 'between', value: ['2026-12-23', '2026-12-23'] })
    searchParams = new URLSearchParams(serializeTree(tree))

    renderWithProviders(<CustomersDealsPage />, { dict })
    await screen.findByText('Acme renewal')

    const dealsCall = (apiCall as jest.Mock).mock.calls
      .map(([url]) => String(url))
      .find((url) => url.startsWith('/api/customers/deals?') && url.includes('created_at'))
    expect(dealsCall).toBeTruthy()
    const params = Object.fromEntries(new URLSearchParams(dealsCall!.split('?')[1]).entries())
    const sentTree = deserializeTree(params)
    const expected = expandCreatedAtDayRules(tree, getUserTimeZone()).root.children[0]
    expect(sentTree?.root.children[0]).toMatchObject({
      field: 'created_at',
      operator: 'between',
      value: expected.type === 'rule' ? expected.value : undefined,
    })
  })
})
