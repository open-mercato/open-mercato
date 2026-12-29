/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import CartAdminListPage from '../page'
import { metadata } from '../page.meta'

type ColumnLike = {
  id?: string
  accessorKey?: string
  meta?: { truncate?: boolean; tooltipContent?: (row: unknown) => string | undefined }
  cell?: (context: { row: { original: unknown } }) => React.ReactNode
}

type CapturedTableProps = {
  entityId?: string
  extensionTableId?: string
  columns: ColumnLike[]
  filters: Array<{ id: string }>
  data: Array<Record<string, unknown>>
  pagination: { totalIsCapped?: boolean; total?: number; pageSize?: number }
  rowActions?: (row: Record<string, unknown>) => React.ReactNode
}

const readApiResultOrThrowMock = jest.fn()
const flashMock = jest.fn()
let grantedFeatures: string[] = []
const tableProps: { current: CapturedTableProps | null } = { current: null }

jest.mock('#generated/entities.ids.generated', () => ({
  E: { cart: { cart: 'cart:cart' } },
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string) => fallback ?? _key
  return { useT: () => translate, useLocale: () => 'en-US' }
})

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/DataTable'),
  DataTable: (props: CapturedTableProps) => {
    tableProps.current = props
    return (
      <div>
        {props.data.map((row) => (
          <div key={String(row.id)} data-testid={`row-${String(row.id)}`}>
            {props.columns.map((column, index) => (
              <div key={column.id ?? column.accessorKey ?? index} data-testid={`cell-${String(row.id)}-${column.id ?? column.accessorKey}`}>
                {column.cell?.({ row: { original: row } })}
              </div>
            ))}
            {props.rowActions?.(row)}
          </div>
        ))}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; href?: string }> }) => (
    <div>
      {items.map((item) => (
        <a key={item.id} data-testid={`row-action-${item.id}`} href={item.href}>
          {item.label}
        </a>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({ ListEmptyState: () => null }))

jest.mock('@open-mercato/ui/primitives/tooltip', () => ({
  SimpleTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures }, isReady: true }),
}))

const CUSTOMER_ID = '4b8b1b9e-0d0c-4c51-9f62-7a9e8f9b2c11'
const APPROVAL_ID = '7e2a2b17-57f8-4f6f-9a1d-1c5c7b4d0a21'

function cartRow(overrides: Record<string, unknown>) {
  return {
    id: 'cart-1',
    kind: 'basket',
    status: 'active',
    channel: 'storefront',
    customerId: null,
    customerName: null,
    email: null,
    currencyCode: 'USD',
    grandTotalGrossAmount: '10.00',
    requiresApproval: false,
    approvalId: null,
    awaitingApprovalSince: null,
    lineCount: 1,
    lastActivityAt: '2026-12-01T10:00:00.000Z',
    expiresAt: '2026-12-31T10:00:00.000Z',
    ...overrides,
  }
}

function mockList(items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  readApiResultOrThrowMock.mockResolvedValue({ items, total: items.length, totalPages: 1, ...extra })
}

async function renderPage() {
  render(<CartAdminListPage />)
  await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
  await waitFor(() => expect(tableProps.current?.data.length ?? 0).toBeGreaterThanOrEqual(0))
}

function column(id: string): ColumnLike {
  const found = tableProps.current?.columns.find((entry) => (entry.id ?? entry.accessorKey) === id)
  if (!found) throw new Error(`[internal] column ${id} missing`)
  return found
}

describe('CartAdminListPage', () => {
  beforeEach(() => {
    readApiResultOrThrowMock.mockReset()
    flashMock.mockReset()
    tableProps.current = null
    grantedFeatures = ['cart.carts.view']
  })

  it('is gated by cart.carts.view and sits in the Ecommerce group', () => {
    expect(metadata.requireFeatures).toEqual(['cart.carts.view'])
    expect(metadata.pageGroupKey).toBe('cart.admin.nav.group')
  })

  it('keeps entityId and the extension table id stable', async () => {
    mockList([])
    await renderPage()
    expect(tableProps.current?.entityId).toBe('cart:cart')
    expect(tableProps.current?.extensionTableId).toBe('cart.carts')
  })

  it('preserves namespace enrichments for injected columns and actions', async () => {
    mockList([cartRow({ _partner: { priority: 'urgent' } })])
    await renderPage()
    await waitFor(() => expect(tableProps.current?.data[0]?._partner).toEqual({ priority: 'urgent' }))
  })

  it('shows "required", never "decided", for a basket with requiresApproval and no approvalId (#8415)', async () => {
    mockList([cartRow({ id: 'cart-required', requiresApproval: true })])
    await renderPage()
    const cell = await screen.findByTestId('cell-cart-required-approval')
    expect(cell).toHaveTextContent('Approval required')
    expect(cell).not.toHaveTextContent('Approval decided')
  })

  it('shows awaiting while awaitingApprovalSince is set and a neutral decided badge after the decision (D-CA4b-1)', async () => {
    mockList([
      cartRow({ id: 'cart-awaiting', requiresApproval: true, approvalId: APPROVAL_ID, awaitingApprovalSince: '2026-12-01T10:00:00.000Z' }),
      cartRow({ id: 'cart-decided', requiresApproval: true, approvalId: APPROVAL_ID }),
      cartRow({ id: 'cart-none' }),
    ])
    await renderPage()
    expect(await screen.findByTestId('cell-cart-awaiting-approval')).toHaveTextContent('Awaiting approval')
    expect(screen.getByTestId('cell-cart-decided-approval')).toHaveTextContent('Approval decided')
    expect(screen.getByTestId('cell-cart-none-approval')).toHaveTextContent('—')
  })

  it('does not truncate the approval column and its tooltip is the badge label, not the raw value (#8416)', async () => {
    mockList([cartRow({ requiresApproval: true })])
    await renderPage()
    const approval = column('approval')
    expect(approval.meta?.truncate).toBe(false)
    const tooltip = approval.meta?.tooltipContent?.(cartRow({ requiresApproval: true }))
    expect(tooltip).toBe('Approval required')
    expect(tooltip).not.toBe('true')
    expect(approval.meta?.tooltipContent?.(cartRow({}))).toBeUndefined()
  })

  it('forwards totalIsCapped into the pagination', async () => {
    mockList([cartRow({})], { total: 1000, totalIsCapped: true })
    await renderPage()
    await waitFor(() => expect(tableProps.current?.pagination.totalIsCapped).toBe(true))
    expect(tableProps.current?.pagination.pageSize).toBe(50)
  })

  it('hides the kind filter without cart.proposals.view and never requests proposals', async () => {
    mockList([])
    await renderPage()
    expect(tableProps.current?.filters.map((filter) => filter.id)).not.toContain('kind')
    expect(tableProps.current?.columns.map((entry) => entry.id ?? entry.accessorKey)).not.toContain('kind')
    expect(String(readApiResultOrThrowMock.mock.calls[0][0])).not.toContain('kind=')
  })

  it('shows the kind filter and column for a cart.* grant', async () => {
    grantedFeatures = ['cart.*']
    mockList([])
    await renderPage()
    expect(tableProps.current?.filters.map((filter) => filter.id)).toEqual([
      'kind',
      'status',
      'channel',
      'customerId',
      'requiresApproval',
      'awaitingApproval',
      'lastActivity',
    ])
    expect(tableProps.current?.columns.map((entry) => entry.id ?? entry.accessorKey)).toContain('kind')
  })

  it('renders a decimal-string total without a float round-trip', async () => {
    mockList([cartRow({ id: 'cart-big', grandTotalGrossAmount: '9007199254740993.25' })])
    await renderPage()
    expect(await screen.findByTestId('cell-cart-big-grandTotalGrossAmount')).toHaveTextContent('$9,007,199,254,740,993.25')
  })

  it('never shows a raw customer id', async () => {
    mockList([
      cartRow({ id: 'cart-named', customerId: CUSTOMER_ID, customerName: 'Acme Ltd', email: 'buyer@acme.test' }),
      cartRow({ id: 'cart-unknown', customerId: CUSTOMER_ID }),
      cartRow({ id: 'cart-guest' }),
    ])
    await renderPage()
    const named = await screen.findByTestId('cell-cart-named-customer')
    expect(named).toHaveTextContent('Acme Ltd')
    expect(named).toHaveTextContent('buyer@acme.test')
    expect(screen.getByTestId('cell-cart-unknown-customer')).toHaveTextContent('Unknown customer')
    expect(screen.getByTestId('cell-cart-guest-customer')).toHaveTextContent('Guest')
    for (const id of ['cart-named', 'cart-unknown', 'cart-guest']) {
      expect(screen.getByTestId(`cell-${id}-customer`)).not.toHaveTextContent(CUSTOMER_ID)
    }
  })

  it('converts the last-activity day range into ISO instants and sends the approval filters as true', async () => {
    mockList([])
    await renderPage()
    readApiResultOrThrowMock.mockClear()
    const props = tableProps.current as unknown as { onFiltersApply: (values: Record<string, unknown>) => void }
    React.act(() => {
      props.onFiltersApply({ awaitingApproval: true, requiresApproval: true, lastActivity: { from: '2026-12-01', to: '2026-12-02' } })
    })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
    const url = new URL(String(readApiResultOrThrowMock.mock.calls[0][0]), 'http://localhost')
    expect(url.searchParams.get('awaitingApproval')).toBe('true')
    expect(url.searchParams.get('requiresApproval')).toBe('true')
    expect(url.searchParams.get('lastActivityFrom')).toBe(new Date(2026, 11, 1).toISOString())
    expect(url.searchParams.get('lastActivityTo')).toBe(new Date(2026, 11, 2, 23, 59, 59, 999).toISOString())
  })

  it('sends the "No" choice of the approval filters as false', async () => {
    mockList([])
    await renderPage()
    readApiResultOrThrowMock.mockClear()
    const props = tableProps.current as unknown as { onFiltersApply: (values: Record<string, unknown>) => void }
    React.act(() => {
      props.onFiltersApply({ awaitingApproval: false, requiresApproval: false })
    })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
    const url = new URL(String(readApiResultOrThrowMock.mock.calls[0][0]), 'http://localhost')
    expect(url.searchParams.get('awaitingApproval')).toBe('false')
    expect(url.searchParams.get('requiresApproval')).toBe('false')
  })

  it('refuses a partial customer id instead of sending a request the API answers with 400', async () => {
    mockList([])
    await renderPage()
    readApiResultOrThrowMock.mockClear()
    const props = tableProps.current as unknown as { onFiltersApply: (values: Record<string, unknown>) => void }
    React.act(() => {
      props.onFiltersApply({ customerId: 'abc-123', status: 'active' })
    })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
    const url = new URL(String(readApiResultOrThrowMock.mock.calls[0][0]), 'http://localhost')
    expect(url.searchParams.get('customerId')).toBeNull()
    expect(url.searchParams.get('status')).toBe('active')
    expect(flashMock).toHaveBeenCalledWith('Enter a full customer ID (UUID).', 'warning')
  })

  it('sends a full customer id', async () => {
    mockList([])
    await renderPage()
    readApiResultOrThrowMock.mockClear()
    const props = tableProps.current as unknown as { onFiltersApply: (values: Record<string, unknown>) => void }
    React.act(() => {
      props.onFiltersApply({ customerId: ' 2f9c0b9e-3b7d-4d8f-a8a2-0c4bbf5f1d01 ' })
    })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalled())
    const url = new URL(String(readApiResultOrThrowMock.mock.calls[0][0]), 'http://localhost')
    expect(url.searchParams.get('customerId')).toBe('2f9c0b9e-3b7d-4d8f-a8a2-0c4bbf5f1d01')
    expect(flashMock).not.toHaveBeenCalled()
  })

  it('falls back to baskets with a flash when the proposal list answers 403', async () => {
    grantedFeatures = ['cart.*']
    mockList([])
    await renderPage()
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock
      .mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))
      .mockResolvedValue({ items: [], total: 0, totalPages: 1 })
    const props = tableProps.current as unknown as { onFiltersApply: (values: Record<string, unknown>) => void }
    React.act(() => {
      props.onFiltersApply({ kind: 'proposal' })
    })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2))
    expect(String(readApiResultOrThrowMock.mock.calls[0][0])).toContain('kind=proposal')
    expect(String(readApiResultOrThrowMock.mock.calls[1][0])).not.toContain('kind=')
    expect(flashMock).toHaveBeenCalledWith('You cannot view proposal carts. Showing baskets instead.', 'warning')
  })

  it('localizes the channel and links each row with the stable open action', async () => {
    mockList([cartRow({ id: 'cart-pay', channel: 'pay_link' })])
    await renderPage()
    expect(await screen.findByTestId('cell-cart-pay-channel')).toHaveTextContent('Pay link')
    expect(screen.getByTestId('row-action-open')).toHaveAttribute('href', '/backend/cart/carts/cart-pay')
  })
})
