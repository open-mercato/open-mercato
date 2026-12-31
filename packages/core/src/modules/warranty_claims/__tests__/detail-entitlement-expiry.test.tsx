/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import enDict from '../i18n/en.json'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}))

jest.mock('@open-mercato/ui/ai/AiChat', () => ({
  AiChat: () => null,
}))

jest.mock('@open-mercato/ui/primitives/date-picker', () => ({
  DatePicker: ({
    id,
    value,
    onChange,
    'aria-label': ariaLabel,
    footer,
    disabled,
  }: {
    id?: string
    value?: Date | null
    onChange: (value: Date | null) => void
    'aria-label'?: string
    footer?: string
    disabled?: boolean
  }) => {
    const formatted = value instanceof Date && !Number.isNaN(value.getTime())
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : ''
    return (
      <div>
        <input
          id={id}
          type="date"
          aria-label={ariaLabel}
          value={formatted}
          disabled={disabled}
          onChange={(event) => {
            const raw = event.target.value
            if (!raw) {
              onChange(null)
              return
            }
            const [year, month, day] = raw.split('-').map(Number)
            onChange(new Date(year, month - 1, day))
          }}
        />
        {footer === 'today-clear' ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={ariaLabel ? `Clear ${ariaLabel}` : 'Clear date'}
            onClick={() => onChange(null)}
          >
            Clear
          </button>
        ) : null}
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    columns,
    data,
    rowActions,
  }: {
    columns: Array<{ id?: string; accessorKey?: string; header?: React.ReactNode; cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
    data: Array<Record<string, unknown>>
    rowActions?: (row: Record<string, unknown>) => React.ReactNode
  }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={String(row.id)} data-testid={`line-row-${String(row.id)}`}>
            {columns.map((column, index) => (
              <td key={column.id ?? column.accessorKey ?? index} data-col-id={column.id ?? column.accessorKey}>
                {column.cell ? column.cell({ row: { original: row } }) : null}
              </td>
            ))}
            {rowActions ? <td>{rowActions(row)}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div>
      {items.map((item) => (
        <button key={item.id} type="button" onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'staff-user-1',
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

import WarrantyClaimDetailPage from '../backend/warranty_claims/[id]/page'

const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()
const CLAIM_ID = '11111111-1111-4111-8111-111111111111'
const DAY_MS = 86_400_000

function isoDay(offsetDays: number): string {
  return `${new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10)}T00:00:00.000Z`
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

let mockLines: Array<Record<string, unknown>>
let lastPutBody: Record<string, unknown> | null

function setupFetch() {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url === '/api/auth/feature-check') {
      return jsonResponse({ ok: false, granted: ['warranty_claims.claim.manage'] })
    }
    if (url === '/api/warranty_claims/settings-general') {
      return jsonResponse({ result: { defaultWarrantyMonths: 12 } })
    }
    if (url === '/api/dictionaries') {
      return jsonResponse({ items: [] })
    }
    if (url.startsWith('/api/warranty_claims?')) {
      return jsonResponse({
        items: [{
          id: CLAIM_ID,
          claimNumber: 'WTY-15053',
          claimType: 'warranty',
          status: 'submitted',
          customerName: 'Test Customer',
          currencyCode: 'USD',
          updatedAt: '2026-12-30T10:00:00.000Z',
        }],
      })
    }
    if (url.startsWith('/api/warranty_claims/lines') && method === 'GET') {
      return jsonResponse({ items: mockLines })
    }
    if (url === '/api/warranty_claims/lines' && method === 'PUT') {
      lastPutBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return jsonResponse({ ok: true, id: lastPutBody.id, claimId: CLAIM_ID })
    }
    if (url.startsWith('/api/warranty_claims/events?')) {
      return jsonResponse({ items: [] })
    }
    if (url.startsWith('/api/warranty_claims/risk?')) {
      return jsonResponse({ ok: true, result: { level: 'none', signals: [] } })
    }
    throw new Error(`[internal] Unexpected request: ${method} ${url}`)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLines = []
  lastPutBody = null
  window.history.pushState({}, '', `/backend/warranty_claims/${CLAIM_ID}`)
  ;(window as unknown as { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock
  setupFetch()
})

afterEach(() => {
  delete (window as unknown as { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
})

describe('WarrantyClaimDetailPage line entitlement badge and warrantyExpiresAt edit form (#15053)', () => {
  it('renders line Entitlement badges using explicit warrantyExpiresAt first in both directions plus fallbacks', async () => {
    mockLines = [
      {
        id: 'line-expired-override',
        claimId: CLAIM_ID,
        lineNo: 1,
        productName: 'Expired Override Part',
        purchaseDate: isoDay(-30),
        warrantyMonths: 12,
        warrantyExpiresAt: isoDay(-2),
        warrantyStatus: 'in_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
      {
        id: 'line-extended-override',
        claimId: CLAIM_ID,
        lineNo: 2,
        productName: 'Extended Override Part',
        purchaseDate: isoDay(-800),
        warrantyMonths: 12,
        warrantyExpiresAt: isoDay(60),
        warrantyStatus: 'out_of_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
      {
        id: 'line-derived-fallback',
        claimId: CLAIM_ID,
        lineNo: 3,
        productName: 'Derived Fallback Part',
        purchaseDate: isoDay(-30),
        warrantyMonths: 12,
        warrantyExpiresAt: null,
        warrantyStatus: 'unknown',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
      {
        id: 'line-manual-status',
        claimId: CLAIM_ID,
        lineNo: 4,
        productName: 'Manual Status Part',
        purchaseDate: null,
        warrantyMonths: null,
        warrantyExpiresAt: null,
        warrantyStatus: 'in_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
    ]

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    const expiredRow = await screen.findByTestId('line-row-line-expired-override')
    const extendedRow = screen.getByTestId('line-row-line-extended-override')
    const derivedRow = screen.getByTestId('line-row-line-derived-fallback')
    const manualRow = screen.getByTestId('line-row-line-manual-status')

    expect(within(expiredRow).getByText('Out of warranty')).toBeInTheDocument()
    expect(within(extendedRow).getByText('In warranty')).toBeInTheDocument()
    expect(within(derivedRow).getByText('In warranty')).toBeInTheDocument()
    expect(within(manualRow).getByText('In warranty')).toBeInTheDocument()
  })

  it('exposes warrantyExpiresAt in the line edit form, updates preview live, and sends null when cleared', async () => {
    const expiredDate = isoDay(-2)
    mockLines = [
      {
        id: 'line-1',
        claimId: CLAIM_ID,
        lineNo: 1,
        productName: 'Shortened Warranty Part',
        purchaseDate: isoDay(-30),
        warrantyMonths: 12,
        warrantyExpiresAt: expiredDate,
        warrantyStatus: 'out_of_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
    ]

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    const row = await screen.findByTestId('line-row-line-1')
    expect(within(row).getByText('Out of warranty')).toBeInTheDocument()

    fireEvent.click(within(row).getByRole('button', { name: 'Edit line' }))
    const dialog = await screen.findByRole('dialog')

    const expiryInput = within(dialog).getByLabelText('Warranty expires at', { selector: 'input' }) as HTMLInputElement
    expect(expiryInput.value).toBe(expiredDate.slice(0, 10))
    expect(within(dialog).getByText('Out of warranty')).toBeInTheDocument()

    // Clear explicit expiry -> preview falls back to purchaseDate + 12 months => In warranty
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear Warranty expires at' }))
    expect(expiryInput.value).toBe('')
    expect(within(dialog).getByText('In warranty')).toBeInTheDocument()

    // Submit -> PUT sends warrantyExpiresAt: null
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastPutBody).not.toBeNull())
    expect(lastPutBody).toMatchObject({
      id: 'line-1',
      claimId: CLAIM_ID,
      warrantyExpiresAt: null,
    })
  })

  it('sends edited warrantyExpiresAt when changed and omits it when untouched on unrelated edits', async () => {
    const futureDate = isoDay(60)
    const pastDate = isoDay(-5)
    mockLines = [
      {
        id: 'line-2',
        claimId: CLAIM_ID,
        lineNo: 1,
        productName: 'Extended Warranty Part',
        purchaseDate: isoDay(-800),
        warrantyMonths: 12,
        warrantyExpiresAt: futureDate,
        warrantyStatus: 'in_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: '2026-12-30T10:00:00.000Z',
      },
    ]

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    // First edit: leave warrantyExpiresAt untouched -> PUT must omit warrantyExpiresAt
    const row = await screen.findByTestId('line-row-line-2')
    fireEvent.click(within(row).getByRole('button', { name: 'Edit line' }))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('In warranty')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastPutBody).not.toBeNull())
    expect(Object.prototype.hasOwnProperty.call(lastPutBody, 'warrantyExpiresAt')).toBe(false)

    // Second edit: set warrantyExpiresAt to a past date -> preview flips and PUT sends the new date
    lastPutBody = null
    fireEvent.click(within(await screen.findByTestId('line-row-line-2')).getByRole('button', { name: 'Edit line' }))
    dialog = await screen.findByRole('dialog')
    const expiryInput = within(dialog).getByLabelText('Warranty expires at', { selector: 'input' }) as HTMLInputElement
    fireEvent.change(expiryInput, { target: { value: pastDate.slice(0, 10) } })
    expect(within(dialog).getByText('Out of warranty')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastPutBody).not.toBeNull())
    expect(lastPutBody).toMatchObject({
      id: 'line-2',
      claimId: CLAIM_ID,
      warrantyExpiresAt: pastDate.slice(0, 10),
    })
  })
})
