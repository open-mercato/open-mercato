/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { addWarrantyMonths } from '../lib/warrantyPreview'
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
    'aria-label': ariaLabel,
    value,
    onChange,
    footer,
    showTodayButton,
    disabled,
  }: {
    id?: string
    'aria-label'?: string
    value?: Date | null
    onChange: (value: Date | null) => void
    footer?: string
    showTodayButton?: boolean
    disabled?: boolean
  }) => {
    const formatted = value instanceof Date && !Number.isNaN(value.getTime())
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : ''
    return (
      <div
        data-testid={`datepicker-${id ?? 'unknown'}`}
        data-show-today={String(showTodayButton ?? true)}
        data-aria-label={ariaLabel ?? ''}
      >
        <input
          id={id}
          aria-label={ariaLabel}
          type="date"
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
            data-testid={`datepicker-clear-${id ?? 'unknown'}`}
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
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function isoDay(offsetDays: number): string {
  return `${new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10)}T00:00:00.000Z`
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const CLAIM_UPDATED_AT = '2026-03-01T10:00:00.000Z'
const LINE_UPDATED_AT = '2026-03-02T10:00:00.000Z'

let mockLines: Array<Record<string, unknown>>
let lastLineMutation: { method: string; body: Record<string, unknown>; lockHeader: string | null } | null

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
          updatedAt: CLAIM_UPDATED_AT,
        }],
      })
    }
    if (url.startsWith('/api/warranty_claims/lines') && method === 'GET') {
      return jsonResponse({ items: mockLines })
    }
    if (url === '/api/warranty_claims/lines' && (method === 'PUT' || method === 'POST')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const headers = new Headers(init?.headers)
      lastLineMutation = { method, body, lockHeader: headers.get(LOCK_HEADER) }
      return jsonResponse(
        method === 'POST'
          ? { id: 'created-line-1', claimId: CLAIM_ID }
          : { ok: true, id: body.id, claimId: CLAIM_ID },
        method === 'POST' ? 201 : 200,
      )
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

function getFieldInput(dialog: HTMLElement, fieldId: string): HTMLInputElement {
  const field = dialog.querySelector(`[data-crud-field-id="${fieldId}"]`) as HTMLElement | null
  if (!field) throw new Error(`Field ${fieldId} not found`)
  const input = field.querySelector('input') as HTMLInputElement | null
  if (!input) throw new Error(`Input inside ${fieldId} not found`)
  return input
}

function getPreviewContainer(dialog: HTMLElement): HTMLElement {
  const field = dialog.querySelector('[data-crud-field-id="entitlementPreview"]') as HTMLElement | null
  if (!field) throw new Error('entitlementPreview field not found')
  return field
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLines = []
  lastLineMutation = null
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
        updatedAt: LINE_UPDATED_AT,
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
        updatedAt: LINE_UPDATED_AT,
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
        updatedAt: LINE_UPDATED_AT,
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
        updatedAt: LINE_UPDATED_AT,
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

  it('exposes clearable warrantyExpiresAt without Today button, updates preview live, and sends null with line lock header when cleared', async () => {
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
        updatedAt: LINE_UPDATED_AT,
      },
    ]

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    const row = await screen.findByTestId('line-row-line-1')
    expect(within(row).getByText('Out of warranty')).toBeInTheDocument()

    fireEvent.click(within(row).getByRole('button', { name: 'Edit line' }))
    const dialog = await screen.findByRole('dialog')

    const expiryPicker = within(dialog).getByTestId('datepicker-warrantyExpiresAt')
    expect(expiryPicker).toHaveAttribute('data-show-today', 'false')
    expect(expiryPicker).toHaveAttribute('data-aria-label', 'Warranty expires at')
    const expiryInput = getFieldInput(dialog, 'warrantyExpiresAt')
    expect(expiryInput.value).toBe(expiredDate.slice(0, 10))
    expect(within(getPreviewContainer(dialog)).getByText('Out of warranty')).toBeInTheDocument()

    // Clear explicit expiry -> preview falls back to purchaseDate + 12 months => In warranty
    fireEvent.click(within(dialog).getByTestId('datepicker-clear-warrantyExpiresAt'))
    expect(expiryInput.value).toBe('')
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()

    // Submit -> PUT sends warrantyExpiresAt: null with line's optimistic-lock header
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastLineMutation).not.toBeNull())
    expect(lastLineMutation?.method).toBe('PUT')
    expect(lastLineMutation?.lockHeader).toBe(LINE_UPDATED_AT)
    expect(lastLineMutation?.body).toMatchObject({
      id: 'line-1',
      claimId: CLAIM_ID,
      warrantyExpiresAt: null,
    })
  })

  it('updates live preview on derived-expiry term edits while preserving explicit overrides on term edits', async () => {
    const oldPurchase = isoDay(-800)
    const derivedExpired = addWarrantyMonths(new Date(oldPurchase), 12).toISOString()
    const explicitFuture = isoDay(60)
    mockLines = [
      {
        id: 'line-derived',
        claimId: CLAIM_ID,
        lineNo: 1,
        productName: 'Derived Expiry Part',
        purchaseDate: oldPurchase,
        warrantyMonths: 12,
        warrantyExpiresAt: derivedExpired,
        warrantyStatus: 'out_of_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: LINE_UPDATED_AT,
      },
      {
        id: 'line-explicit',
        claimId: CLAIM_ID,
        lineNo: 2,
        productName: 'Explicit Override Part',
        purchaseDate: oldPurchase,
        warrantyMonths: 12,
        warrantyExpiresAt: explicitFuture,
        warrantyStatus: 'in_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: LINE_UPDATED_AT,
      },
    ]

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    // Derived line: extending warrantyMonths 12 -> 48 without touching warrantyExpiresAt flips preview live
    const derivedRow = await screen.findByTestId('line-row-line-derived')
    fireEvent.click(within(derivedRow).getByRole('button', { name: 'Edit line' }))
    let dialog = await screen.findByRole('dialog')
    expect(within(getPreviewContainer(dialog)).getByText('Out of warranty')).toBeInTheDocument()
    fireEvent.change(getFieldInput(dialog, 'warrantyMonths'), { target: { value: '48' } })
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastLineMutation).not.toBeNull())
    expect(Object.prototype.hasOwnProperty.call(lastLineMutation?.body, 'warrantyExpiresAt')).toBe(false)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    // Explicit override line: editing warrantyMonths 12 -> 6 without touching warrantyExpiresAt keeps In warranty
    lastLineMutation = null
    const explicitRow = await screen.findByTestId('line-row-line-explicit')
    fireEvent.click(within(explicitRow).getByRole('button', { name: 'Edit line' }))
    dialog = await screen.findByRole('dialog')
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()
    fireEvent.change(getFieldInput(dialog, 'warrantyMonths'), { target: { value: '6' } })
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastLineMutation).not.toBeNull())
    expect(Object.prototype.hasOwnProperty.call(lastLineMutation?.body, 'warrantyExpiresAt')).toBe(false)
  })

  it('preserves manual warrantyStatus when editing purchaseDate alone and sends edited warrantyExpiresAt on change', async () => {
    const pastDate = isoDay(-5)
    mockLines = [
      {
        id: 'line-manual-partial',
        claimId: CLAIM_ID,
        lineNo: 1,
        productName: 'Manual Partial Part',
        purchaseDate: isoDay(-40),
        warrantyMonths: null,
        warrantyExpiresAt: null,
        warrantyStatus: 'in_warranty',
        qtyClaimed: '1',
        lineStatus: 'pending',
        updatedAt: LINE_UPDATED_AT,
      },
    ]

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    const row = await screen.findByTestId('line-row-line-manual-partial')
    fireEvent.click(within(row).getByRole('button', { name: 'Edit line' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()

    // Editing purchaseDate alone (warrantyMonths stays null, warrantyExpiresAt stays null) preserves manual status
    fireEvent.change(getFieldInput(dialog, 'purchaseDate'), { target: { value: isoDay(-20).slice(0, 10) } })
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()

    // Setting an explicit past expiry overrides manual status and is sent on Save
    fireEvent.change(getFieldInput(dialog, 'warrantyExpiresAt'), { target: { value: pastDate.slice(0, 10) } })
    expect(within(getPreviewContainer(dialog)).getByText('Out of warranty')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastLineMutation).not.toBeNull())
    expect(lastLineMutation?.body).toMatchObject({
      id: 'line-manual-partial',
      claimId: CLAIM_ID,
      warrantyExpiresAt: pastDate.slice(0, 10),
    })
  })

  it('sends explicit warrantyExpiresAt and parent claim optimistic-lock header on Add line (POST)', async () => {
    const futureDate = isoDay(90)
    mockLines = []

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    fireEvent.click(await screen.findByRole('button', { name: 'Add line' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(getFieldInput(dialog, 'productName'), { target: { value: 'New Explicit Expiry Part' } })
    fireEvent.change(getFieldInput(dialog, 'warrantyExpiresAt'), { target: { value: futureDate.slice(0, 10) } })
    expect(within(getPreviewContainer(dialog)).getByText('In warranty')).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(lastLineMutation).not.toBeNull())
    expect(lastLineMutation?.method).toBe('POST')
    expect(lastLineMutation?.lockHeader).toBe(CLAIM_UPDATED_AT)
    expect(lastLineMutation?.body).toMatchObject({
      claimId: CLAIM_ID,
      productName: 'New Explicit Expiry Part',
      warrantyExpiresAt: futureDate.slice(0, 10),
    })
  })
})
