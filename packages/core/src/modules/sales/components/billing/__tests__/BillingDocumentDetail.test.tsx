/** @jest-environment jsdom */
import * as React from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { BillingDocumentDetailPage, BillingDocumentDetailView } from '../BillingDocumentDetail'

const mockTranslate = (key: string, fallback?: string, params?: Record<string, string | number>) =>
  Object.entries(params ?? {}).reduce((text, [name, value]) => text.replace(`{${name}}`, String(value)), fallback ?? key)

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate, useLocale: () => 'en' }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/forms', () => ({
  FormHeader: ({ title, entityTypeLabel, statusBadge }: { title: string; entityTypeLabel: string; statusBadge: React.ReactNode }) => (
    <header>
      <span>{entityTypeLabel}</span>
      <h1>{title}</h1>
      {statusBadge}
    </header>
  ),
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
  RecordNotFoundState: ({ label, backHref }: { label: string; backHref: string }) => <a href={backHref}>{label}</a>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

type SpotProps = { spotId: string; context: Record<string, unknown>; data: unknown }
const mockSpot = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: (props: SpotProps) => {
    mockSpot(props)
    return <div data-testid="injection-spot" data-spot-id={props.spotId} />
  },
}))

const INVOICE_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const MEMO_ID = '55555555-5555-4555-8555-555555555555'
const LINE_ID = '66666666-6666-4666-8666-666666666666'
const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const eur = (amount: string) => ({ amount, currencyCode: 'EUR' })

const invoiceDetail = {
  invoice: {
    id: INVOICE_ID,
    invoiceNumber: 'INV-0001',
    status: 'issued',
    statusEntryId: null,
    issueDate: '2026-12-01T00:00:00.000Z',
    dueDate: null,
    currencyCode: 'EUR',
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    createdAt: null,
    updatedAt: '2026-12-01T10:00:00.000Z',
  },
  lines: [{
    id: LINE_ID,
    lineNumber: 1,
    kind: 'product',
    name: 'Coffee beans',
    sku: 'CB-1',
    description: null,
    quantity: '2',
    quantityUnit: null,
    taxRate: '23',
    unitPriceNet: eur('50.00'),
    unitPriceGross: eur('61.50'),
    taxAmount: eur('23.00'),
    totalNet: eur('100.00'),
    totalGross: eur('123.00'),
  }],
  creditMemos: [{ id: MEMO_ID, creditMemoNumber: 'CM-0001', issueDate: null, status: null, total: eur('23.00') }],
  order: { id: ORDER_ID, orderNumber: 'SO-0001', customerName: 'Acme' },
  totals: {
    subtotalNet: eur('100.00'),
    discount: eur('0.00'),
    tax: eur('23.00'),
    grandTotalNet: eur('100.00'),
    grandTotalGross: eur('123.00'),
    credited: eur('23.00'),
    paid: eur('0.00'),
    outstanding: eur('100.00'),
  },
  recurringPeriod: { periodIndex: 3, periodStart: '2026-12-01', periodEnd: '2026-12-31' },
  protected: true,
  canManage: false,
  updatedAt: '2026-12-01T10:00:00.000Z',
}

afterEach(() => {
  cleanup()
  jest.mocked(apiCall).mockReset()
  mockSpot.mockClear()
})

describe('BillingDocumentDetailView', () => {
  it('renders the invoice header, links, lines, totals and credit memos', () => {
    render(<BillingDocumentDetailView data={{ kind: 'invoice', detail: invoiceDetail }} backLabel="Back" />)

    expect(screen.getByRole('heading', { name: 'INV-0001' })).toBeInTheDocument()
    expect(screen.getByText('issued')).toBeInTheDocument()
    expect(screen.getByText(/Billing period 4:/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'SO-0001' })).toHaveAttribute('href', `/backend/sales/orders/${ORDER_ID}`)
    expect(screen.getByText('Acme')).toBeInTheDocument()
    expect(screen.getByText('Coffee beans')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'CM-0001' })).toHaveAttribute('href', `/backend/sales/credit-memos/${MEMO_ID}`)
    expect(screen.getByTestId('billing-total-outstanding')).toHaveTextContent('100.00')
    expect(screen.getByTestId('billing-total-credited')).toHaveTextContent('23.00')
  })

  it('renders a credit memo with its invoice link and without an order', () => {
    render(
      <BillingDocumentDetailView
        backLabel="Back"
        data={{
          kind: 'credit_memo',
          detail: {
            creditMemo: {
              id: MEMO_ID,
              creditMemoNumber: 'CM-0001',
              status: null,
              statusEntryId: null,
              reason: 'Damaged',
              issueDate: null,
              currencyCode: 'EUR',
              organizationId: ORG_ID,
              tenantId: TENANT_ID,
              createdAt: null,
              updatedAt: null,
            },
            lines: [],
            invoice: { id: INVOICE_ID, invoiceNumber: 'INV-0001' },
            order: null,
            totals: { subtotalNet: eur('0.00'), tax: eur('0.00'), grandTotalNet: eur('0.00'), grandTotalGross: eur('0.00') },
            recurringPeriod: null,
            protected: false,
            canManage: false,
            updatedAt: null,
          },
        }}
      />,
    )

    expect(screen.getByRole('link', { name: 'INV-0001' })).toHaveAttribute('href', `/backend/sales/invoices/${INVOICE_ID}`)
    expect(screen.getByText('Damaged')).toBeInTheDocument()
    expect(screen.getByText('No lines.')).toBeInTheDocument()
    expect(screen.queryByTestId('billing-total-outstanding')).toBeNull()
  })
})

describe('BillingDocumentDetailPage', () => {
  it('loads the invoice from its detail route', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: true, status: 200, result: invoiceDetail } as Awaited<ReturnType<typeof apiCall>>)
    render(<BillingDocumentDetailPage kind="invoice" id={INVOICE_ID} />)

    expect(await screen.findByRole('heading', { name: 'INV-0001' })).toBeInTheDocument()
    expect(jest.mocked(apiCall).mock.calls[0][0]).toBe(`/api/sales/invoices/${INVOICE_ID}`)
  })

  it('shows the not-found state on 404', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: false, status: 404, result: null } as Awaited<ReturnType<typeof apiCall>>)
    render(<BillingDocumentDetailPage kind="credit_memo" id={MEMO_ID} />)

    await waitFor(() => expect(screen.getByRole('link', { name: 'Document not found.' })).toHaveAttribute('href', '/backend/sales/credit-memos'))
  })

  it('shows an error when the request fails', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: false, status: 500, result: null } as Awaited<ReturnType<typeof apiCall>>)
    render(<BillingDocumentDetailPage kind="invoice" id={INVOICE_ID} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
  })
})

describe('billing document header injection spot', () => {
  it('exposes detail:sales.invoice:header with the document scope', () => {
    render(<BillingDocumentDetailView data={{ kind: 'invoice', detail: invoiceDetail }} backLabel="Back" />)

    expect(screen.getByTestId('injection-spot')).toHaveAttribute('data-spot-id', 'detail:sales.invoice:header')
    const props = mockSpot.mock.calls.at(-1)?.[0] as SpotProps
    expect(props.data).toBe(invoiceDetail)
    expect(props.context).toMatchObject({
      kind: 'invoice',
      documentId: INVOICE_ID,
      canManage: false,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
  })

  it('refetches the document when a widget calls reload', async () => {
    jest.mocked(apiCall).mockResolvedValue({ ok: true, status: 200, result: invoiceDetail } as Awaited<ReturnType<typeof apiCall>>)
    render(<BillingDocumentDetailPage kind="invoice" id={INVOICE_ID} />)
    await screen.findByRole('heading', { name: 'INV-0001' })

    const props = mockSpot.mock.calls.at(-1)?.[0] as SpotProps
    await act(async () => {
      ;(props.context.reload as () => void)()
    })

    await waitFor(() => expect(jest.mocked(apiCall)).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('heading', { name: 'INV-0001' })).toBeInTheDocument()
  })

  it('uses detail:sales.credit_memo:header for credit memos', async () => {
    jest.mocked(apiCall).mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        creditMemo: {
          id: MEMO_ID, creditMemoNumber: 'CM-0001', status: null, statusEntryId: null, reason: null, issueDate: null,
          currencyCode: 'EUR', organizationId: ORG_ID, tenantId: TENANT_ID, createdAt: null, updatedAt: null,
        },
        lines: [],
        invoice: null,
        order: null,
        totals: { subtotalNet: eur('0'), tax: eur('0'), grandTotalNet: eur('0'), grandTotalGross: eur('0') },
        recurringPeriod: null,
        protected: false,
        canManage: true,
        updatedAt: null,
      },
    } as Awaited<ReturnType<typeof apiCall>>)
    render(<BillingDocumentDetailPage kind="credit_memo" id={MEMO_ID} />)

    expect(await screen.findByTestId('injection-spot')).toHaveAttribute('data-spot-id', 'detail:sales.credit_memo:header')
    expect((mockSpot.mock.calls.at(-1)?.[0] as SpotProps).context).toMatchObject({ kind: 'credit_memo', canManage: true })
  })
})
