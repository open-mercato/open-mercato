/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CreditPanelWidget } from '../credit-panel'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('next/link', () => {
  const React = require('react')
  return ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
})
jest.mock('@open-mercato/ui/backend/DataTable', () => {
  const React = require('react')
  type Column = { id: string; cell: (input: { row: { original: Record<string, unknown> } }) => React.ReactNode }
  type Props = {
    columns: Column[]
    data: Array<Record<string, unknown>>
    isLoading?: boolean
    emptyState?: React.ReactNode
    pagination?: { page: number; totalPages: number; onPageChange: (page: number) => void }
  }
  return {
    DataTable: ({ columns, data, isLoading, emptyState, pagination }: Props) => (
      <div data-testid="ledger-table">
        {!isLoading && data.length === 0 ? emptyState : null}
        {data.map((row) => (
          <div key={String(row.id)} data-testid={`ledger-row-${String(row.id)}`}>
            {columns.map((column) => (
              <div key={column.id}>{column.cell({ row: { original: row } })}</div>
            ))}
          </div>
        ))}
        {pagination && pagination.page < pagination.totalPages ? (
          <button type="button" onClick={() => pagination.onPageChange(pagination.page + 1)}>
            next-page
          </button>
        ) : null}
      </div>
    ),
  }
})

const grantedFeatures: { current: string[] } = { current: [] }
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: grantedFeatures.current }, isReady: true }),
}))

const enabledModules: { current: string[] } = { current: ['customers'] }
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: (moduleId: string) => enabledModules.current.includes(moduleId),
}))

const apiCallMock = jest.mocked(apiCall)

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const COMPANY_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const ORDER_ID = '44444444-4444-4444-8444-444444444444'

type AccountOverrides = Partial<{
  limit: string
  exposure: string
  available: string
  isOnHold: boolean
  holdReason: string | null
}>

function accountRow(overrides: AccountOverrides = {}) {
  return {
    id: ACCOUNT_ID,
    organization_id: '55555555-5555-4555-8555-555555555555',
    tenant_id: '66666666-6666-4666-8666-666666666666',
    customer_id: COMPANY_ID,
    currency_code: 'EUR',
    is_on_hold: overrides.isOnHold ?? false,
    hold_reason: overrides.holdReason ?? null,
    updated_at: '2026-12-01T10:00:00.000Z',
    creditLimit: { amount: overrides.limit ?? '1000', currencyCode: 'EUR' },
    exposure: { amount: overrides.exposure ?? '150', currencyCode: 'EUR' },
    available: { amount: overrides.available ?? '850', currencyCode: 'EUR' },
  }
}

function ledgerEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'entry-1',
    creditAccountId: ACCOUNT_ID,
    entryType: 'adjust',
    amount: { amount: '150', currencyCode: 'EUR' },
    balanceAfter: { amount: '150', currencyCode: 'EUR' },
    sourceType: 'manual',
    sourceId: null,
    relatedEntryId: null,
    linkedOrderId: null,
    idempotencyKey: 'adjust:auto:1',
    createdByActorType: 'staff_user',
    createdByUserId: null,
    note: 'Goodwill',
    createdAt: '2026-12-01T10:00:00.000Z',
    orderId: null,
    ...overrides,
  }
}

type MockResponse = { ok: boolean; status: number; result: unknown }

function mockApi(options: {
  accounts?: MockResponse
  ledger?: (url: string) => MockResponse
}) {
  apiCallMock.mockImplementation(async (input: unknown) => {
    const url = String(input)
    const reply = url.includes('/ledger')
      ? options.ledger?.(url) ?? { ok: true, status: 200, result: { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 } }
      : options.accounts ?? { ok: true, status: 200, result: { items: [accountRow()] } }
    return { ...reply, response: {} as Response } as never
  })
}

function renderPanel(context: Record<string, unknown> = { resourceKind: 'customers.company', resourceId: COMPANY_ID }) {
  return renderWithProviders(<CreditPanelWidget context={context} />)
}

beforeEach(() => {
  jest.clearAllMocks()
  grantedFeatures.current = ['customer_groups.credit.view']
  enabledModules.current = ['customers']
})

describe('CreditPanelWidget states', () => {
  it('shows exposure, limit and available with the settlement statement', async () => {
    mockApi({})
    renderPanel()
    expect(await screen.findByTestId('credit-account-exposure')).toHaveTextContent('150')
    expect(screen.getByTestId('credit-account-limit')).toHaveTextContent('1,000')
    expect(screen.getByTestId('credit-account-available')).toHaveTextContent('850')
    expect(
      screen.getByText('Payments are not settled automatically. Record a received payment as a negative adjustment.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Available credit is below zero; new on-account orders are refused.')).toBeNull()
    expect(screen.queryByText('This customer holds prepaid credit.')).toBeNull()
    expect(apiCallMock.mock.calls[0][0]).toBe(
      `/api/customer_groups/customer-groups/credit-accounts?customerId=${COMPANY_ID}&pageSize=50`,
    )
  })

  it('warns when available credit is below zero', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [accountRow({ limit: '0', exposure: '150', available: '-150' })] } } })
    renderPanel()
    expect(await screen.findByText('Available credit is below zero; new on-account orders are refused.')).toBeInTheDocument()
    expect(screen.queryByText('This customer holds prepaid credit.')).toBeNull()
  })

  it('warns about prepaid credit when available exceeds the limit', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [accountRow({ exposure: '-200.5', available: '1200.5' })] } } })
    renderPanel()
    expect(await screen.findByText('This customer holds prepaid credit.')).toBeInTheDocument()
    expect(screen.getByTestId('credit-account-exposure')).toHaveTextContent('-')
  })

  it('renders a no-access state on 403, distinct from the empty state', async () => {
    mockApi({ accounts: { ok: false, status: 403, result: { error: 'Forbidden' } } })
    renderPanel()
    expect(await screen.findByText('No access to credit accounts')).toBeInTheDocument()
    expect(screen.queryByText('No credit account')).toBeNull()
  })

  it('renders the empty state when the customer has no account', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    renderPanel()
    expect(await screen.findByText('No credit account')).toBeInTheDocument()
    expect(screen.queryByText('No access to credit accounts')).toBeNull()
  })

  it('drops list rows that do not match the list schema', async () => {
    mockApi({
      accounts: { ok: true, status: 200, result: { items: [{ ...accountRow(), creditLimit: 1000 }, { id: 'broken' }] } },
    })
    renderPanel()
    expect(await screen.findByText('No credit account')).toBeInTheDocument()
  })

  it('wraps an unbroken hold reason', async () => {
    const longReason = 'a'.repeat(400)
    mockApi({ accounts: { ok: true, status: 200, result: { items: [accountRow({ isOnHold: true, holdReason: longReason })] } } })
    renderPanel()
    const reason = await screen.findByText((content) => content.includes(longReason))
    expect(reason.className).toContain('break-words')
    expect(screen.getByText('On hold')).toBeInTheDocument()
  })
})

describe('CreditPanelWidget on a person page', () => {
  it('links a person with a company to the company page', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    renderPanel({
      resourceKind: 'customers.person',
      resourceId: PERSON_ID,
      data: { canViewCompanies: true, company: { id: COMPANY_ID, displayName: 'Acme' } },
    })
    expect(await screen.findByText('Credit for Acme is managed on the company page.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the company page' })).toHaveAttribute(
      'href',
      `/backend/customers/companies-v2/${COMPANY_ID}`,
    )
    await waitFor(() => expect(screen.queryByText('Loading credit accounts…')).toBeNull())
    expect(screen.queryByText('No credit account')).toBeNull()
  })

  it('shows the notice without the company link when the customers module is disabled', async () => {
    enabledModules.current = []
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    renderPanel({
      resourceKind: 'customers.person',
      resourceId: PERSON_ID,
      data: { canViewCompanies: true, company: { id: COMPANY_ID, displayName: 'Acme' } },
    })
    expect(await screen.findByText('Credit for Acme is managed on the company page.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open the company page' })).toBeNull()
  })

  it('still lists person-level accounts of a person with a company', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [{ ...accountRow(), customer_id: PERSON_ID }] } } })
    renderPanel({
      resourceKind: 'customers.person',
      resourceId: PERSON_ID,
      data: { canViewCompanies: true, company: { id: COMPANY_ID, displayName: 'Acme' } },
    })
    expect(
      await screen.findByText('Checkout uses the company’s credit account, not the person-level accounts below.'),
    ).toBeInTheDocument()
    expect(screen.getByTestId(`credit-account-${ACCOUNT_ID}`)).toBeInTheDocument()
  })

  it('says accounts are created on the company when the host cannot tell', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    renderPanel({ resourceKind: 'customers.person', resourceId: PERSON_ID, data: { canViewCompanies: false, company: null } })
    expect(
      await screen.findByText('Credit accounts of a person who belongs to a company are created on the company page.'),
    ).toBeInTheDocument()
  })

  it('treats a person without a company like a company page', async () => {
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    renderPanel({ resourceKind: 'customers.person', resourceId: PERSON_ID, data: { canViewCompanies: true, company: null } })
    expect(await screen.findByText('No credit account')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open the company page' })).toBeNull()
  })

  it('renders nothing for another resource kind', () => {
    mockApi({})
    const { container } = renderPanel({ resourceKind: 'sales.order', resourceId: 'x' })
    expect(container).toBeEmptyDOMElement()
    expect(apiCallMock).not.toHaveBeenCalled()
  })
})

describe('CreditPanelWidget ledger', () => {
  async function openLedger() {
    fireEvent.click(await screen.findByRole('button', { name: 'Show ledger' }))
    return screen.findByTestId('ledger-table')
  }

  it('labels types, sources and release reasons and links the order', async () => {
    mockApi({
      ledger: () => ({
        ok: true,
        status: 200,
        result: {
          items: [
            ledgerEntry({ id: 'release-1', entryType: 'release', sourceType: 'checkout', createdByActorType: 'system', note: 'order_cancelled', orderId: ORDER_ID }),
            ledgerEntry({ id: 'adjust-1' }),
          ],
          total: 2,
          page: 1,
          pageSize: 20,
          totalPages: 1,
        },
      }),
    })
    renderPanel()
    await openLedger()
    const release = await screen.findByTestId('ledger-row-release-1')
    expect(within(release).getByText('Release')).toBeInTheDocument()
    expect(within(release).getByText('Checkout')).toBeInTheDocument()
    expect(within(release).getByText('System')).toBeInTheDocument()
    expect(within(release).getByText('Order cancelled')).toBeInTheDocument()
    expect(within(release).getByRole('link', { name: 'View order' })).toHaveAttribute('href', `/backend/sales/orders/${ORDER_ID}`)
    const adjust = screen.getByTestId('ledger-row-adjust-1')
    expect(within(adjust).getByText('Adjustment')).toBeInTheDocument()
    expect(within(adjust).getByText('Manual')).toBeInTheDocument()
    expect(within(adjust).getByText('Staff')).toBeInTheDocument()
    expect(within(adjust).getByText('Goodwill')).toBeInTheDocument()
    expect(within(adjust).queryByRole('link', { name: 'View order' })).toBeNull()
  })

  it('requests the next ledger page with pageSize 20', async () => {
    mockApi({
      ledger: (url) => ({
        ok: true,
        status: 200,
        result: {
          items: [ledgerEntry({ id: url.includes('page=2') ? 'page-2' : 'page-1' })],
          total: 25,
          page: url.includes('page=2') ? 2 : 1,
          pageSize: 20,
          totalPages: 2,
        },
      }),
    })
    renderPanel()
    await openLedger()
    await screen.findByTestId('ledger-row-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'next-page' }))
    await screen.findByTestId('ledger-row-page-2')
    const ledgerUrls = apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/ledger'))
    expect(ledgerUrls).toEqual([
      `/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/ledger?page=1&pageSize=20`,
      `/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/ledger?page=2&pageSize=20`,
    ])
  })
})
