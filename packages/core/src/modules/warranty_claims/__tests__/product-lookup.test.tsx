/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useT: () => translate }
})

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: ({ onChange }: { onChange: (value: string | null) => void }) => (
    <div>
      <button type="button" onClick={() => onChange('product-a')}>Product A</button>
      <button type="button" onClick={() => onChange('product-b')}>Product B</button>
    </div>
  ),
}))

import {
  ClaimLineProductPicker,
  EntitlementChip,
  computeEntitlementPreview,
  formatDatePickerValue,
  parseDatePickerValue,
  toDateOnlyInput,
} from '../backend/components/productLookup'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill
  })
  return { promise, resolve }
}

function productResponse(id: string, title: string) {
  return {
    result: {
      items: [{ id, title, sku: `${id}-sku`, isConfigurable: false }],
    },
  }
}

describe('ClaimLineProductPicker', () => {
  it('ignores a stale product response after a newer selection', async () => {
    const first = deferred<ReturnType<typeof productResponse>>()
    const second = deferred<ReturnType<typeof productResponse>>()
    const onPick = jest.fn()
    apiCallMock.mockImplementation((url: string) => {
      if (url.includes('/api/catalog/variants')) return Promise.resolve({ result: { items: [] } })
      if (url.includes('product-a')) return first.promise
      if (url.includes('product-b')) return second.promise
      return Promise.resolve({ result: { items: [] } })
    })

    render(
      <ClaimLineProductPicker
        value={{}}
        onPick={onPick}
        onClear={() => undefined}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Product A' }))
    fireEvent.click(screen.getByRole('button', { name: 'Product B' }))

    await act(async () => {
      second.resolve(productResponse('product-b', 'Product B'))
      await second.promise
    })
    await waitFor(() => expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ productId: 'product-b' })))

    await act(async () => {
      first.resolve(productResponse('product-a', 'Product A'))
      await first.promise
    })

    expect(onPick).toHaveBeenCalledTimes(1)
  })
})

describe('computeEntitlementPreview and EntitlementChip (#15053)', () => {
  const AT = new Date('2026-03-01T12:00:00.000Z')

  it('prefers expired explicit warrantyExpiresAt over future purchaseDate + warrantyMonths', () => {
    const status = computeEntitlementPreview(
      {
        purchaseDate: '2026-02-01T00:00:00.000Z',
        warrantyMonths: 12,
        warrantyExpiresAt: '2026-02-28T00:00:00.000Z',
        warrantyStatus: 'in_warranty',
      },
      AT,
    )
    expect(status).toBe('out_of_warranty')
    render(<EntitlementChip status={status} t={(key) => key} />)
    expect(screen.getByText('warranty_claims.form.entitlement.outOfWarranty')).toBeInTheDocument()
  })

  it('prefers future explicit warrantyExpiresAt over expired purchaseDate + warrantyMonths', () => {
    const status = computeEntitlementPreview(
      {
        purchaseDate: '2024-01-15T00:00:00.000Z',
        warrantyMonths: 12,
        warrantyExpiresAt: '2026-06-01T00:00:00.000Z',
        warrantyStatus: 'out_of_warranty',
      },
      AT,
    )
    expect(status).toBe('in_warranty')
    render(<EntitlementChip status={status} t={(key) => key} />)
    expect(screen.getByText('warranty_claims.form.entitlement.inWarranty')).toBeInTheDocument()
  })

  it('falls back to purchaseDate + warrantyMonths, then stored warrantyStatus, then unknown', () => {
    expect(
      computeEntitlementPreview(
        {
          purchaseDate: '2026-02-01T00:00:00.000Z',
          warrantyMonths: 12,
          warrantyExpiresAt: null,
        },
        AT,
      ),
    ).toBe('in_warranty')
    expect(
      computeEntitlementPreview(
        {
          purchaseDate: '2024-01-15T00:00:00.000Z',
          warrantyMonths: 12,
          warrantyExpiresAt: null,
        },
        AT,
      ),
    ).toBe('out_of_warranty')
    expect(
      computeEntitlementPreview(
        {
          purchaseDate: null,
          warrantyMonths: null,
          warrantyExpiresAt: null,
          warrantyStatus: 'in_warranty',
        },
        AT,
      ),
    ).toBe('in_warranty')
    expect(
      computeEntitlementPreview(
        {
          purchaseDate: null,
          warrantyMonths: null,
          warrantyExpiresAt: null,
        },
        AT,
      ),
    ).toBe('unknown')
  })

  it('handles exact-timestamp boundary, zero months, invalid expiry, invalid now, and unknown chip rendering', () => {
    expect(
      computeEntitlementPreview({ warrantyExpiresAt: '2026-03-01T12:00:00.000Z' }, AT),
    ).toBe('in_warranty')
    expect(
      computeEntitlementPreview({ warrantyExpiresAt: '2026-03-01T11:59:59.999Z' }, AT),
    ).toBe('out_of_warranty')
    expect(
      computeEntitlementPreview({ purchaseDate: '2026-02-01T00:00:00.000Z', warrantyMonths: 0 }, AT),
    ).toBe('out_of_warranty')
    expect(
      computeEntitlementPreview(
        { purchaseDate: '2026-02-01T00:00:00.000Z', warrantyMonths: 12, warrantyExpiresAt: 'not-a-date' },
        AT,
      ),
    ).toBe('in_warranty')
    expect(
      computeEntitlementPreview({ warrantyExpiresAt: '2026-06-01T00:00:00.000Z' }, new Date('invalid')),
    ).toBe('unknown')
    expect(
      computeEntitlementPreview(new Date('2026-02-01T00:00:00.000Z'), 12, new Date('invalid')),
    ).toBe('unknown')
    const { container } = render(<EntitlementChip status="unknown" t={(key) => key} />)
    expect(container.firstChild).toBeNull()
  })

  it('preserves backward-compatible positional signature with optional explicit expiry', () => {
    expect(
      computeEntitlementPreview(new Date('2026-02-01T00:00:00.000Z'), 12, AT),
    ).toBe('in_warranty')
    expect(
      computeEntitlementPreview(
        new Date('2026-02-01T00:00:00.000Z'),
        12,
        AT,
        new Date('2026-02-28T00:00:00.000Z'),
      ),
    ).toBe('out_of_warranty')
    expect(
      computeEntitlementPreview(
        new Date('2024-01-15T00:00:00.000Z'),
        12,
        AT,
        '2026-06-01',
      ),
    ).toBe('in_warranty')
  })

  it('normalizes date-only inputs safely across ISO offsets, invalid strings, and local Dates', () => {
    expect(toDateOnlyInput('2026-01-01T00:30:00+02:00')).toBe('2025-12-31')
    expect(toDateOnlyInput('2026-02-28')).toBe('2026-02-28')
    expect(toDateOnlyInput('not-a-date-at-all')).toBe('')
    expect(toDateOnlyInput(new Date(2026, 2, 15))).toBe('2026-03-15')
    expect(parseDatePickerValue('2026-02-31')).toBeNull()
    expect(formatDatePickerValue(parseDatePickerValue('2026-03-15'))).toBe('2026-03-15')
  })
})
