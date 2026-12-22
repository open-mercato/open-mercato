/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall, apiCallOrThrow, readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import {
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
} from '@open-mercato/shared/modules/widgets/injection-loader'
import { CreditPanelWidget } from '../credit-panel'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: jest.fn(),
  apiCallOrThrow: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/crud'),
  createCrud: jest.fn(),
  updateCrud: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))
jest.mock('@open-mercato/ui/primitives/dialog', () => {
  const React = require('react')
  return {
    Dialog: ({ children, open }: { children: React.ReactNode; open: boolean }) => (open ? <div>{children}</div> : null),
    DialogContent: React.forwardRef(function DialogContent(
      { children, onKeyDown }: { children: React.ReactNode; onKeyDown?: (event: React.KeyboardEvent) => void },
      ref: React.Ref<HTMLDivElement>,
    ) {
      return (
        <div ref={ref} role="dialog" onKeyDown={onKeyDown}>
          {children}
        </div>
      )
    }),
    DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  }
})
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
const apiCallOrThrowMock = jest.mocked(apiCallOrThrow)
const createCrudMock = jest.mocked(createCrud)
const updateCrudMock = jest.mocked(updateCrud)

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

function renderPanel(
  context: Record<string, unknown> = { resourceKind: 'customers.company', resourceId: COMPANY_ID },
  locale = 'en',
) {
  return renderWithProviders(<CreditPanelWidget context={context} />, { locale })
}

beforeEach(() => {
  jest.clearAllMocks()
  grantedFeatures.current = ['customer_groups.credit.view']
  enabledModules.current = ['customers']
})

describe('credit panel section integration', () => {
  beforeEach(() => {
    const widgetId = 'example.injection.credit-section'
    registerCoreInjectionWidgets([{
      moduleId: 'example',
      key: 'example:credit-section',
      widgetId,
      source: 'app',
      loader: async () => ({
        metadata: { id: widgetId, title: 'Credit section', features: ['customer_groups.credit.view'] },
        Widget: ({ context }: { context: { customerId: string } }) => (
          <output data-testid="credit-section">{context.customerId}</output>
        ),
      }),
    }])
    registerCoreInjectionTables([{
      moduleId: 'example',
      table: { 'detail:customer_groups.credit:sections': [widgetId] },
    }])
  })

  afterEach(() => {
    cleanup()
    registerCoreInjectionTables([])
    registerCoreInjectionWidgets([])
  })

  it('mounts a registered section for the current customer only after their accounts load', async () => {
    mockApi({})
    const view = renderPanel()
    expect(screen.queryByTestId('credit-section')).toBeNull()
    expect(await screen.findByTestId('credit-section')).toHaveTextContent(COMPANY_ID)
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    view.rerender(<CreditPanelWidget context={{ resourceKind: 'customers.person', resourceId: PERSON_ID }} />)
    expect(screen.queryByTestId('credit-section')).toBeNull()
    expect(await screen.findByTestId('credit-section')).toHaveTextContent(PERSON_ID)
  })

  it.each([403, 500])('keeps sections unmounted after a %i response', async (status) => {
    mockApi({ accounts: { ok: false, status, result: null } })
    renderPanel()
    await screen.findByText(status === 403 ? 'No access to credit accounts' : 'Failed to load the credit accounts.')
    expect(screen.queryByTestId('credit-section')).toBeNull()
  })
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

describe('CreditPanelWidget stale responses', () => {
  it('ignores a late accounts answer for the previous customer', async () => {
    const otherCompanyId = '77777777-7777-4777-8777-777777777777'
    const otherAccountId = '88888888-8888-4888-8888-888888888888'
    let releaseFirst: (value: unknown) => void = () => undefined
    apiCallMock.mockImplementation(async (input: unknown) => {
      const url = String(input)
      if (url.includes(`customerId=${COMPANY_ID}`)) {
        await new Promise((resolve) => {
          releaseFirst = resolve
        })
        return { ok: true, status: 200, result: { items: [accountRow()] }, response: {} as Response } as never
      }
      return {
        ok: true,
        status: 200,
        result: { items: [{ ...accountRow(), id: otherAccountId, customer_id: otherCompanyId }] },
        response: {} as Response,
      } as never
    })
    const view = renderPanel()
    view.rerender(<CreditPanelWidget context={{ resourceKind: 'customers.company', resourceId: otherCompanyId }} />)
    expect(await screen.findByTestId(`credit-account-${otherAccountId}`)).toBeInTheDocument()
    await act(async () => {
      releaseFirst(undefined)
    })
    expect(screen.queryByTestId(`credit-account-${ACCOUNT_ID}`)).toBeNull()
    expect(screen.getByTestId(`credit-account-${otherAccountId}`)).toBeInTheDocument()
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
    enabledModules.current = ['customers', 'sales']
    grantedFeatures.current = ['customer_groups.credit.view', 'sales.orders.view']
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

  it.each([
    ['the viewer lacks sales.orders.view', ['customers', 'sales'], ['customer_groups.credit.view']],
    ['the sales module is disabled', ['customers'], ['customer_groups.credit.view', 'sales.orders.view']],
  ])('keeps the order reference without a link when %s', async (_label, modules, features) => {
    enabledModules.current = modules
    grantedFeatures.current = features
    mockApi({
      ledger: () => ({
        ok: true,
        status: 200,
        result: {
          items: [ledgerEntry({ id: 'release-1', entryType: 'release', sourceType: 'checkout', note: 'order_cancelled', orderId: ORDER_ID })],
          total: 1,
          page: 1,
          pageSize: 20,
          totalPages: 1,
        },
      }),
    })
    renderPanel()
    await openLedger()
    const release = await screen.findByTestId('ledger-row-release-1')
    expect(within(release).getByText('Order cancelled')).toBeInTheDocument()
    expect(within(release).queryByRole('link', { name: 'View order' })).toBeNull()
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

const MANAGE = 'customer_groups.credit.manage'
const ADJUST = 'customer_groups.credit.adjust'

function serverError(message: string, extras: Record<string, unknown>) {
  return Object.assign(new Error(message), extras)
}

function dialogTextboxes() {
  return within(screen.getByRole('dialog')).getAllByRole('textbox')
}

describe('CreditPanelWidget gating', () => {
  it('shows no write actions with credit.view only', async () => {
    mockApi({})
    renderPanel()
    await screen.findByTestId(`credit-account-${ACCOUNT_ID}`)
    expect(screen.queryByRole('button', { name: 'Create credit account' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit credit account' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Post credit adjustment' })).toBeNull()
  })

  it('offers create and edit with credit.manage, and adjust only with credit.adjust', async () => {
    grantedFeatures.current = ['customer_groups.credit.view', MANAGE]
    mockApi({})
    renderPanel()
    await screen.findByTestId(`credit-account-${ACCOUNT_ID}`)
    expect(screen.getByRole('button', { name: 'Create credit account' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit credit account' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Post credit adjustment' })).toBeNull()
  })

  it('offers adjust without create or edit with credit.adjust alone', async () => {
    grantedFeatures.current = ['customer_groups.credit.view', ADJUST]
    mockApi({})
    renderPanel()
    await screen.findByTestId(`credit-account-${ACCOUNT_ID}`)
    expect(screen.getByRole('button', { name: 'Post credit adjustment' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create credit account' })).toBeNull()
  })

  it('offers no create on a person with a company or when the host cannot tell', async () => {
    grantedFeatures.current = ['customer_groups.credit.view', MANAGE]
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    const withCompany = renderPanel({
      resourceKind: 'customers.person',
      resourceId: PERSON_ID,
      data: { canViewCompanies: true, company: { id: COMPANY_ID, displayName: 'Acme' } },
    })
    await screen.findByText('Credit for Acme is managed on the company page.')
    await waitFor(() => expect(screen.queryByText('Loading credit accounts…')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Create credit account' })).toBeNull()
    withCompany.unmount()

    renderPanel({ resourceKind: 'customers.person', resourceId: PERSON_ID, data: { canViewCompanies: false, company: null } })
    await screen.findByText('Credit accounts of a person who belongs to a company are created on the company page.')
    await waitFor(() => expect(screen.queryByText('Loading credit accounts…')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Create credit account' })).toBeNull()
  })

  it('offers create on a person without a company', async () => {
    grantedFeatures.current = ['customer_groups.credit.view', MANAGE]
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
    renderPanel({ resourceKind: 'customers.person', resourceId: PERSON_ID, data: { canViewCompanies: true, company: null } })
    expect(await screen.findByRole('button', { name: 'Create credit account' })).toBeInTheDocument()
  })

  it('offers no create in the no-access state', async () => {
    grantedFeatures.current = ['customer_groups.credit.view', MANAGE]
    mockApi({ accounts: { ok: false, status: 403, result: { error: 'Forbidden' } } })
    renderPanel()
    await screen.findByText('No access to credit accounts')
    expect(screen.queryByRole('button', { name: 'Create credit account' })).toBeNull()
  })
})

describe('CreditPanelWidget create dialog', () => {
  beforeEach(() => {
    grantedFeatures.current = ['customer_groups.credit.view', MANAGE]
    mockApi({ accounts: { ok: true, status: 200, result: { items: [] } } })
  })

  async function openCreate() {
    fireEvent.click(await screen.findByRole('button', { name: 'Create credit account' }))
    return screen.findByRole('button', { name: 'Create' })
  }

  it('creates an account with the limit as MoneyInput in the typed currency', async () => {
    createCrudMock.mockResolvedValue({ ok: true, status: 201, result: { id: ACCOUNT_ID }, response: {} as Response } as never)
    renderPanel()
    const submit = await openCreate()
    const [currency, limit] = dialogTextboxes()
    fireEvent.change(currency, { target: { value: ' eur ' } })
    fireEvent.change(limit, { target: { value: '1000' } })
    fireEvent.click(submit)
    await waitFor(() => expect(createCrudMock).toHaveBeenCalledTimes(1))
    expect(createCrudMock).toHaveBeenCalledWith(
      'customer_groups/customer-groups/credit-accounts',
      { customerId: COMPANY_ID, creditLimit: { amount: '1000', currencyCode: 'EUR' } },
      expect.anything(),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('refuses an invalid currency code without a request', async () => {
    renderPanel()
    const submit = await openCreate()
    const [currency, limit] = dialogTextboxes()
    fireEvent.change(currency, { target: { value: 'EURO' } })
    fireEvent.change(limit, { target: { value: '10' } })
    fireEvent.click(submit)
    expect((await screen.findAllByText('Enter a three-letter currency code, for example EUR.')).length).toBeGreaterThan(0)
    expect(createCrudMock).not.toHaveBeenCalled()
  })

  it('shows credit_account_exists on the currency field', async () => {
    createCrudMock.mockRejectedValue(
      serverError('A credit account already exists for this customer and currency.', { code: 'credit_account_exists', status: 409 }),
    )
    renderPanel()
    const submit = await openCreate()
    const [currency, limit] = dialogTextboxes()
    fireEvent.change(currency, { target: { value: 'EUR' } })
    fireEvent.change(limit, { target: { value: '10' } })
    fireEvent.click(submit)
    expect(
      (await screen.findAllByText('A credit account already exists for this customer and currency.')).length,
    ).toBeGreaterThan(0)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('CreditPanelWidget edit dialog', () => {
  beforeEach(() => {
    grantedFeatures.current = ['customer_groups.credit.view', MANAGE]
    mockApi({})
  })

  async function openEdit() {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit credit account' }))
    return screen.findByRole('button', { name: 'Save' })
  }

  it.each(['', 'abc', '-5', '10.505'])('refuses the limit %p without calling updateCrud', async (value) => {
    renderPanel()
    const save = await openEdit()
    fireEvent.change(dialogTextboxes()[0], { target: { value } })
    fireEvent.click(save)
    await waitFor(() => expect(within(screen.getByRole('dialog')).queryAllByText(/limit|required/i).length).toBeGreaterThan(0))
    expect(updateCrudMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  it('submits a zero limit as MoneyInput in the account currency with the optimistic-lock header', async () => {
    const seenHeaders: Array<Readonly<Record<string, string>>> = []
    updateCrudMock.mockImplementation(async () => {
      seenHeaders.push(readScopedApiRequestHeaders())
      return { ok: true, status: 200, result: { ok: true }, response: {} as Response } as never
    })
    renderPanel()
    const save = await openEdit()
    expect(dialogTextboxes()[0]).toHaveValue('1000')
    fireEvent.change(dialogTextboxes()[0], { target: { value: '0' } })
    fireEvent.click(save)
    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledTimes(1))
    expect(updateCrudMock).toHaveBeenCalledWith(
      'customer_groups/customer-groups/credit-accounts',
      { id: ACCOUNT_ID, creditLimit: { amount: '0', currencyCode: 'EUR' }, isOnHold: false, holdReason: null },
      expect.anything(),
    )
    const lockHeader = Object.entries(seenHeaders[0] ?? {}).find(([name]) => name.toLowerCase().includes('optimistic-lock'))
    expect(lockHeader?.[1]).toBe('2026-12-01T10:00:00.000Z')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('CreditPanelWidget adjust dialog', () => {
  let uuidCounter = 0

  beforeEach(() => {
    grantedFeatures.current = ['customer_groups.credit.view', ADJUST]
    mockApi({})
    uuidCounter = 0
    jest
      .spyOn(globalThis.crypto, 'randomUUID')
      .mockImplementation(() => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}` as `${string}-${string}-${string}-${string}-${string}`)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  async function openAdjust(locale = 'en') {
    renderPanel(undefined, locale)
    fireEvent.click(await screen.findByRole('button', { name: 'Post credit adjustment' }))
    return screen.findByRole('button', { name: 'Post adjustment' })
  }

  function fillAdjust(amount: string, note: string) {
    const [amountInput, noteInput] = dialogTextboxes()
    fireEvent.change(amountInput, { target: { value: amount } })
    fireEvent.change(noteInput, { target: { value: note } })
  }

  function postedBodies() {
    return apiCallOrThrowMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)))
  }

  it.each([
    ['12,50', '12.5'],
    ['-12,50', '-12.5'],
  ])('sends %p typed under pl as an exact MoneyInput', async (typed, expected) => {
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: { entry: {} }, response: {} as Response } as never)
    const post = await openAdjust('pl')
    fillAdjust(typed, 'Payment received')
    fireEvent.click(post)
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
    expect(apiCallOrThrowMock.mock.calls[0][0]).toBe(`/api/customer_groups/customer-groups/credit-accounts/${ACCOUNT_ID}/adjust`)
    expect(postedBodies()[0]).toEqual({
      amount: { amount: expected, currencyCode: 'EUR' },
      note: 'Payment received',
      idempotencyKey: expect.any(String),
    })
  })

  it.each(['0', '12,505'])('refuses %p without a request', async (typed) => {
    const post = await openAdjust('pl')
    fillAdjust(typed, 'Note')
    fireEvent.click(post)
    expect(
      (await screen.findAllByText('Enter an amount other than zero, with up to two decimal places.')).length,
    ).toBeGreaterThan(0)
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('reuses the idempotency key for an identical resubmit and mints a new one after a change', async () => {
    apiCallOrThrowMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const post = await openAdjust()
    fillAdjust('150', 'Goodwill')
    fireEvent.click(post)
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post adjustment' })).not.toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Post adjustment' }))
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Post adjustment' })).not.toBeDisabled())
    fillAdjust('150', 'Goodwill credit')
    fireEvent.click(screen.getByRole('button', { name: 'Post adjustment' }))
    await waitFor(() => expect(apiCallOrThrowMock).toHaveBeenCalledTimes(3))
    const keys = postedBodies().map((body) => body.idempotencyKey)
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).not.toBe(keys[0])
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('maps a 400 invalid_amount body to the amount field', async () => {
    apiCallOrThrowMock.mockRejectedValue(serverError('The amount is not valid for this account.', { code: 'invalid_amount', status: 400 }))
    const post = await openAdjust()
    fillAdjust('150', 'Goodwill')
    fireEvent.click(post)
    expect((await screen.findAllByText('The amount is not valid for this account.')).length).toBeGreaterThan(0)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('shows a server refusal such as no_account as a form error and keeps the dialog open', async () => {
    apiCallOrThrowMock.mockRejectedValue(serverError('The credit account is no longer live.', { code: 'no_account', status: 422 }))
    const post = await openAdjust()
    fillAdjust('150', 'Goodwill')
    fireEvent.click(post)
    expect((await screen.findAllByText('The credit account is no longer live.')).length).toBeGreaterThan(0)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('closes, refetches the accounts and reloads an open ledger after a post', async () => {
    apiCallOrThrowMock.mockResolvedValue({ ok: true, status: 200, result: { entry: {} }, response: {} as Response } as never)
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Show ledger' }))
    await screen.findByTestId('ledger-table')
    const countCalls = (part: string) => apiCallMock.mock.calls.filter(([url]) => String(url).includes(part)).length
    const ledgerBefore = countCalls('/ledger')
    const accountsBefore = countCalls('/credit-accounts?')
    fireEvent.click(screen.getByRole('button', { name: 'Post credit adjustment' }))
    await screen.findByRole('button', { name: 'Post adjustment' })
    fillAdjust('-20', 'Payment received')
    fireEvent.click(screen.getByRole('button', { name: 'Post adjustment' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(countCalls('/credit-accounts?')).toBeGreaterThan(accountsBefore))
    await waitFor(() => expect(countCalls('/ledger')).toBeGreaterThan(ledgerBefore))
  })
})
