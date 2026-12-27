/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { isValidReferenceUnitCode, REFERENCE_UNIT_CODES } from '@open-mercato/shared/lib/units/unitCodes'
import { productCreateSchema, productUpdateSchema } from '../../../data/validators'
import { ProductUomSection } from '../ProductUomSection'
import { createInitialProductFormValues } from '../productForm'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('../hooks/useUnitPriceDisplayEnabled', () => ({
  useUnitPriceDisplayEnabled: () => ({ enabled: true, isLoading: false }),
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (v: string) => void; children: React.ReactNode }) => (
    <div data-testid="mock-select" data-value={value ?? ''} onClick={() => onValueChange?.(value ?? '')}>
      {children}
    </div>
  ),
  SelectTrigger: ({ id, children }: { id?: string; children: React.ReactNode }) => (
    <button type="button" id={id}>{children}</button>
  ),
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <div role="option" aria-selected={false} data-option-value={value}>{children}</div>
  ),
}))

describe('Catalog unit price reference units (#11669)', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('includes length unit "m" in built-in reference unit codes and validates dictionary codes', () => {
    expect(REFERENCE_UNIT_CODES).toContain('m')
    expect(isValidReferenceUnitCode('m')).toBe(true)
    expect(isValidReferenceUnitCode('M')).toBe(true)
    expect(isValidReferenceUnitCode('roll')).toBe(true)
    expect(isValidReferenceUnitCode('100g')).toBe(true)
    expect(isValidReferenceUnitCode('')).toBe(false)
    expect(isValidReferenceUnitCode('invalid unit with spaces')).toBe(false)
  })

  it('accepts "m" and custom dictionary reference units in product create/update schemas', () => {
    const baseScope = {
      organizationId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
    }
    const createdWithMeter = productCreateSchema.safeParse({
      ...baseScope,
      title: 'Copper Cable',
      defaultUnit: 'm',
      unitPriceEnabled: true,
      unitPriceReferenceUnit: 'm',
      unitPriceBaseQuantity: 1,
    })
    expect(createdWithMeter.success).toBe(true)
    if (createdWithMeter.success) {
      expect(createdWithMeter.data.unitPriceReferenceUnit).toBe('m')
    }

    const updatedWithCustom = productUpdateSchema.safeParse({
      ...baseScope,
      id: '33333333-3333-4333-8333-333333333333',
      unitPriceEnabled: true,
      unitPriceReferenceUnit: 'Roll',
      unitPriceBaseQuantity: 1,
    })
    expect(updatedWithCustom.success).toBe(true)
    if (updatedWithCustom.success) {
      expect(updatedWithCustom.data.unitPriceReferenceUnit).toBe('roll')
    }
  })

  it('offers "1 m" and additional Units of Measure dictionary entries in ProductUomSection', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        entries: [
          { id: 'u-1', value: 'm', label: 'Metr (długość)' },
          { id: 'u-2', value: 'roll', label: 'Roll' },
        ],
      },
    })

    const initial = {
      ...createInitialProductFormValues(),
      defaultUnit: 'm',
      unitPriceEnabled: true,
      unitPriceReferenceUnit: 'm',
      unitPriceBaseQuantity: '1',
    }

    render(
      <I18nProvider locale="en" dict={{}}>
        <ProductUomSection values={initial} errors={{}} setValue={jest.fn()} />
      </I18nProvider>,
    )

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/catalog/dictionaries/unit',
        undefined,
        { fallback: { entries: [] } },
      )
    })

    expect(screen.getByText('1 m')).toBeTruthy()
    expect(await screen.findByText('1 Roll')).toBeTruthy()
  })
})
