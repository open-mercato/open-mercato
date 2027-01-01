/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import enDict from '../i18n/en.json'

const pushMock = jest.fn()
const replaceMock = jest.fn()
const searchParamsValue = new URLSearchParams()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock, refresh: jest.fn() }),
  usePathname: () => '/backend/warranty_claims',
  useSearchParams: () => searchParamsValue,
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'staff-user-1',
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useCurrentOrganization: () => ({ id: 'org-1', name: 'Org 1' }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: () => undefined,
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

jest.mock('../backend/components/useUserDisplayNames', () => ({
  useUserDisplayNames: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    actions,
    bulkActions,
    data,
    emptyState,
    exporter,
    rowActions,
  }: {
    actions?: React.ReactNode
    bulkActions?: Array<{ id: string; label: string }>
    data: Array<{ id: string; claimNumber?: string | null }>
    emptyState?: React.ReactNode
    exporter?: unknown
    rowActions?: (row: unknown) => React.ReactNode
  }) => (
    <div data-testid="claims-datatable">
      <div data-testid="toolbar-actions">{actions}</div>
      {exporter ? <button type="button">Export</button> : null}
      <div data-testid="bulk-actions">
        {(bulkActions ?? []).map((action) => (
          <button key={action.id} type="button">
            {action.label}
          </button>
        ))}
      </div>
      {data.length === 0 ? (
        <div data-testid="empty-state">{emptyState}</div>
      ) : (
        <div data-testid="rows">
          {data.map((row) => (
            <div key={row.id} data-testid={`row-${row.id}`}>
              <span>{row.claimNumber}</span>
              {rowActions ? rowActions(row) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  ),
}))

import WarrantyClaimsPage from '../backend/page'

const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()

const SUBMITTED_CLAIM = {
  id: 'claim-submitted-1',
  claimNumber: 'WTY-15022-01',
  claimType: 'warranty',
  channel: 'staff',
  status: 'submitted',
  priority: 'normal',
  customerName: 'Acme Buyer',
  orderId: null,
  orderNumber: null,
  awaitingStaffReply: false,
  slaDueAt: null,
  slaAtRiskAt: null,
  slaPausedAt: null,
  submittedAt: '2026-12-30T10:00:00.000Z',
  assigneeUserId: null,
  updatedAt: '2026-12-30T10:00:00.000Z',
}

let listItems: Array<Record<string, unknown>>
let featureHandler: () => Promise<Response>

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function renderListPage() {
  return renderWithProviders(<WarrantyClaimsPage />, { dict: enDict })
}

async function openRowActionsMenu(rowId = SUBMITTED_CLAIM.id) {
  const row = await screen.findByTestId(`row-${rowId}`)
  const trigger = within(row).getByRole('button', { name: /Open actions/i })
  fireEvent.click(trigger)
  return screen.findByRole('menu')
}

beforeEach(() => {
  jest.clearAllMocks()
  listItems = [SUBMITTED_CLAIM]
  featureHandler = async () => jsonResponse({ ok: false, granted: [] })
  window.history.pushState({}, '', '/backend/warranty_claims')
  ;(window as unknown as { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock
  fetchMock.mockImplementation(async (input) => {
    const url = String(input)
    if (url === '/api/auth/feature-check') {
      return featureHandler()
    }
    if (url === '/api/warranty_claims/stats') {
      return jsonResponse({
        ok: true,
        result: {
          openByStatus: {},
          overdue: 0,
          slaAtRisk: 0,
          assignedToMe: 0,
          resolvedLast30d: 0,
          avgResolutionDays: null,
          approvalRatePct: null,
          approvedLast30d: 0,
          approvalTotalLast30d: 0,
          recoveredLast30dByCurrency: [],
          slaAtRiskThresholdPct: 80,
        },
      })
    }
    if (url.startsWith('/api/warranty_claims?')) {
      return jsonResponse({
        items: listItems,
        total: listItems.length,
        totalPages: 1,
        totalIsCapped: false,
      })
    }
    throw new Error(`[internal] Unexpected request: ${url}`)
  })
})

afterEach(() => {
  delete (window as unknown as { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
})

describe('WarrantyClaimsPage permission gating (#15022)', () => {
  it('hides create, assign, start review, cancel, and bulk actions for a view-only user while keeping Open, Open in new tab, and Export', async () => {
    featureHandler = async () => jsonResponse({ ok: false, granted: [] })
    renderListPage()

    expect(await screen.findByText(SUBMITTED_CLAIM.claimNumber)).toBeInTheDocument()
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/auth/feature-check')).toBe(true)
    })

    const featureCall = fetchMock.mock.calls.find(([input]) => String(input) === '/api/auth/feature-check')
    expect(JSON.parse(String(featureCall?.[1]?.body)).features).toEqual([
      'warranty_claims.claim.create',
      'warranty_claims.claim.manage',
    ])

    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export' })).toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).queryAllByRole('button')).toHaveLength(0)

    const menu = await openRowActionsMenu()
    const itemLabels = within(menu).getAllByRole('menuitem').map((item) => item.textContent?.trim())
    expect(itemLabels).toEqual(['Open', 'Open in new tab'])
  })

  it('hides the empty-state create CTA for a view-only user and shows it when warranty_claims.claim.create is granted', async () => {
    listItems = []
    featureHandler = async () => jsonResponse({ ok: false, granted: [] })
    const { unmount } = renderListPage()

    expect(await screen.findByText('No claims yet')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    unmount()

    featureHandler = async () => jsonResponse({ ok: false, granted: ['warranty_claims.claim.create'] })
    renderListPage()

    expect(await screen.findByText('No claims yet')).toBeInTheDocument()
    const createLinks = await screen.findAllByRole('link', { name: 'New claim' })
    expect(createLinks.length).toBeGreaterThanOrEqual(2)
  })

  it('shows New claim but hides manage row and bulk actions for a user with only create + view', async () => {
    featureHandler = async () => jsonResponse({ ok: false, granted: ['warranty_claims.claim.create'] })
    renderListPage()

    expect(await screen.findByText(SUBMITTED_CLAIM.claimNumber)).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'New claim' })).toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).queryAllByRole('button')).toHaveLength(0)

    const menu = await openRowActionsMenu()
    const itemLabels = within(menu).getAllByRole('menuitem').map((item) => item.textContent?.trim())
    expect(itemLabels).toEqual(['Open', 'Open in new tab'])
  })

  it('shows manage row and bulk actions but hides New claim for a user with only manage + view', async () => {
    featureHandler = async () => jsonResponse({ ok: false, granted: ['warranty_claims.claim.manage'] })
    renderListPage()

    expect(await screen.findByText(SUBMITTED_CLAIM.claimNumber)).toBeInTheDocument()
    await waitFor(() => {
      expect(within(screen.getByTestId('bulk-actions')).getByRole('button', { name: 'Assign selected' })).toBeInTheDocument()
    })

    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    const bulkLabels = within(screen.getByTestId('bulk-actions')).getAllByRole('button').map((btn) => btn.textContent?.trim())
    expect(bulkLabels).toEqual(['Assign selected', 'Start review for selected', 'Cancel selected'])

    const menu = await openRowActionsMenu()
    const itemLabels = within(menu).getAllByRole('menuitem').map((item) => item.textContent?.trim())
    expect(itemLabels).toEqual(['Open', 'Open in new tab', 'Assign', 'Assign to me', 'Start review', 'Cancel claim'])
  })

  it.each([
    ['ok: true', { ok: true, granted: ['warranty_claims.claim.create', 'warranty_claims.claim.manage'] }],
    ['wildcard warranty_claims.*', { ok: false, granted: ['warranty_claims.*'] }],
    ['wildcard *', { ok: false, granted: ['*'] }],
  ])('enables both create and manage actions for %s', async (_label, responseBody) => {
    featureHandler = async () => jsonResponse(responseBody)
    renderListPage()

    expect(await screen.findByText(SUBMITTED_CLAIM.claimNumber)).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'New claim' })).toBeInTheDocument()
    const bulkLabels = within(screen.getByTestId('bulk-actions')).getAllByRole('button').map((btn) => btn.textContent?.trim())
    expect(bulkLabels).toEqual(['Assign selected', 'Start review for selected', 'Cancel selected'])

    const menu = await openRowActionsMenu()
    const itemLabels = within(menu).getAllByRole('menuitem').map((item) => item.textContent?.trim())
    expect(itemLabels).toEqual(['Open', 'Open in new tab', 'Assign', 'Assign to me', 'Start review', 'Cancel claim'])
  })

  it('stays fail-closed while the feature check is pending and on HTTP or network errors', async () => {
    const pending = deferredResponse()
    featureHandler = () => pending.promise
    const { unmount } = renderListPage()

    expect(await screen.findByText(SUBMITTED_CLAIM.claimNumber)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).queryAllByRole('button')).toHaveLength(0)

    await act(async () => {
      pending.resolve(jsonResponse({ error: 'Internal Server Error' }, 500))
    })
    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).queryAllByRole('button')).toHaveLength(0)
    unmount()

    featureHandler = async () => {
      throw new TypeError('Failed to fetch')
    }
    renderListPage()

    expect(await screen.findByText(SUBMITTED_CLAIM.claimNumber)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).queryAllByRole('button')).toHaveLength(0)
  })

  it('re-checks permissions on organization scope change and ignores stale responses', async () => {
    const staleScopeResponse = deferredResponse()
    let callCount = 0
    featureHandler = () => {
      callCount += 1
      if (callCount === 1) {
        return Promise.resolve(jsonResponse({
          ok: true,
          granted: ['warranty_claims.claim.create', 'warranty_claims.claim.manage'],
        }))
      }
      if (callCount === 2) {
        return staleScopeResponse.promise
      }
      return Promise.resolve(jsonResponse({ ok: false, granted: [] }))
    }

    renderListPage()

    expect(await screen.findByRole('link', { name: 'New claim' })).toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).getAllByRole('button')).toHaveLength(3)

    // Switch scope twice: second call hangs, third returns view-only.
    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-2', tenantId: 'tenant-1' })
    })
    await waitFor(() => expect(callCount).toBe(2))
    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()

    act(() => {
      emitOrganizationScopeChanged({ organizationId: 'org-3', tenantId: 'tenant-1' })
    })
    await waitFor(() => expect(callCount).toBe(3))

    // Resolve stale second response with full permissions — must be ignored.
    await act(async () => {
      staleScopeResponse.resolve(jsonResponse({
        ok: true,
        granted: ['warranty_claims.claim.create', 'warranty_claims.claim.manage'],
      }))
    })

    expect(screen.queryByRole('link', { name: 'New claim' })).not.toBeInTheDocument()
    expect(within(screen.getByTestId('bulk-actions')).queryAllByRole('button')).toHaveLength(0)
  })
})
