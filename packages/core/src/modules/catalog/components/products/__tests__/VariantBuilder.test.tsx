/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'

// Radix Select uses pointer capture / scrollIntoView APIs that jsdom doesn't implement.
if (typeof window !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => undefined
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined
}
import {
  VariantBuilder,
  VariantBasicsSection,
  VariantOptionValuesSection,
  VariantDimensionsSection,
  VariantPricesSection,
  VariantMediaSection,
} from '../VariantBuilder'
import type { VariantFormValues } from '../variantForm'
import type { PriceKindSummary, TaxRateSummary } from '../productForm'
import type { OptionDefinition } from '../variantForm'

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, asChild, ...props }: any) => (
    <button {...props} type={props.type || 'button'}>
      {children}
    </button>
  ),
}))
jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: ({ children, ...props }: any) => <input {...props}>{children}</input>,
}))
jest.mock('@open-mercato/ui/primitives/label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}))
jest.mock('@open-mercato/ui/primitives/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
  }: {
    checked?: boolean
    onCheckedChange?: (next: boolean) => void
  }) => (
    <input
      role="switch"
      type="checkbox"
      checked={!!checked}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
    />
  ),
}))
let mockLocale = 'en'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string, vars?: Record<string, unknown>) => {
    const base = (fallback ?? key) as string
    if (vars) return base.replace(/\{\{(\w+)\}\}/g, (_, token) => String(vars[token] ?? ''))
    return base
  }
  return { useT: () => translate, useOptionalLocale: () => mockLocale }
})

jest.mock('../ProductMediaManager', () => ({
  ProductMediaManager: (props: Record<string, unknown>) => (
    <div
      data-testid="product-media-manager"
      data-entity-id={props.entityId}
      data-show-label={String(props.showLabel)}
    />
  ),
}))
jest.mock('../MetadataEditor', () => ({
  MetadataEditor: () => <div data-testid="metadata-editor" />,
}))
const mockOmnibusRowProps: Array<Record<string, unknown>> = []
jest.mock('../../PriceEditorOmnibusRow', () => ({
  PriceEditorOmnibusRow: (props: Record<string, unknown>) => {
    mockOmnibusRowProps.push(props)
    return <div data-testid="omnibus-row" />
  },
}))

jest.mock('#generated/entities.ids.generated', () => ({ E: { catalog: { catalog_product_variant: 'mock-variant-entity-id' } } }), {
  virtual: true,
})

function createDefaultValues(overrides?: Partial<VariantFormValues>): VariantFormValues {
  return {
    name: '',
    sku: '',
    barcode: '',
    isDefault: false,
    isActive: true,
    optionValues: {},
    metadata: {},
    mediaDraftId: 'draft-123',
    mediaItems: [],
    defaultMediaId: null,
    defaultMediaUrl: '',
    prices: {},
    taxRateId: null,
    customFieldsetCode: null,
    ...overrides,
  }
}

function createPriceKinds(): PriceKindSummary[] {
  return [
    { id: 'pk-1', code: 'retail', title: 'Retail', currencyCode: 'eur', displayMode: 'excluding-tax' },
    { id: 'pk-2', code: 'wholesale', title: 'Wholesale', currencyCode: 'usd', displayMode: 'including-tax' },
  ]
}

function createTaxRates(): TaxRateSummary[] {
  return [
    { id: 'tax-1', name: 'Standard', code: 'std', rate: 20, isDefault: true },
    { id: 'tax-2', name: 'Reduced', code: 'red', rate: 10, isDefault: false },
  ]
}

function createOptionDefinitions(): OptionDefinition[] {
  return [
    {
      id: 'opt-1',
      code: 'color',
      label: 'Color',
      values: [
        { id: 'v-red', label: 'Red' },
        { id: 'v-blue', label: 'Blue' },
      ],
    },
    {
      id: 'opt-2',
      code: 'size',
      label: 'Size',
      values: [
        { id: 'v-sm', label: 'Small' },
        { id: 'v-lg', label: 'Large' },
      ],
    },
  ]
}

describe('VariantBasicsSection', () => {
  it('renders name input with placeholder', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues()} setValue={setValue} errors={{}} />)
    const nameInput = screen.getByPlaceholderText('e.g., Blue / Small')
    expect(nameInput).toBeInTheDocument()
  })

  it('renders SKU and barcode inputs', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues()} setValue={setValue} errors={{}} />)
    expect(screen.getByPlaceholderText('Unique identifier')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('EAN, UPC, etc.')).toBeInTheDocument()
  })

  it('displays SKU validation error inline and marks the SKU input invalid', () => {
    const setValue = jest.fn()
    render(
      <VariantBasicsSection
        values={createDefaultValues({ sku: 'BAD\u200BSKU' })}
        setValue={setValue}
        errors={{ sku: 'SKU must not contain control characters, invisible formatting characters, or line breaks.' }}
      />,
    )
    expect(screen.getByPlaceholderText('Unique identifier')).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'SKU must not contain control characters, invisible formatting characters, or line breaks.',
    )
  })

  it('displays name value from form values', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues({ name: 'Blue / Small' })} setValue={setValue} errors={{}} />)
    const nameInput = screen.getByPlaceholderText('e.g., Blue / Small') as HTMLInputElement
    expect(nameInput.value).toBe('Blue / Small')
  })

  it('calls setValue when name input changes', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues()} setValue={setValue} errors={{}} />)
    const nameInput = screen.getByPlaceholderText('e.g., Blue / Small')
    fireEvent.change(nameInput, { target: { value: 'Green / Medium' } })
    expect(setValue).toHaveBeenCalledWith('name', 'Green / Medium')
  })

  it('renders isDefault and isActive switch toggles', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues()} setValue={setValue} errors={{}} />)
    const switches = screen.getAllByRole('switch')
    expect(switches).toHaveLength(2)
  })

  it('calls setValue when isDefault switch is toggled', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues({ isDefault: false })} setValue={setValue} errors={{}} />)
    const switches = screen.getAllByRole('switch')
    fireEvent.click(switches[0])
    expect(setValue).toHaveBeenCalledWith('isDefault', true)
  })

  it('displays error message when name has error', () => {
    const setValue = jest.fn()
    render(<VariantBasicsSection values={createDefaultValues()} setValue={setValue} errors={{ name: 'Name is required' }} />)
    expect(screen.getByText('Name is required')).toBeInTheDocument()
  })
})

describe('VariantOptionValuesSection', () => {
  it('renders nothing when optionDefinitions is empty', () => {
    const setValue = jest.fn()
    const { container } = render(
      <VariantOptionValuesSection values={createDefaultValues()} setValue={setValue} optionDefinitions={[]} />,
    )
    expect(container.innerHTML).toBe('')
  })

  it('renders select elements for each option definition', () => {
    const setValue = jest.fn()
    render(
      <VariantOptionValuesSection
        values={createDefaultValues()}
        setValue={setValue}
        optionDefinitions={createOptionDefinitions()}
      />,
    )
    expect(screen.getByText('Color')).toBeInTheDocument()
    expect(screen.getByText('Size')).toBeInTheDocument()
  })

  it('calls setValue with merged optionValues when select changes', () => {
    const setValue = jest.fn()
    render(
      <VariantOptionValuesSection
        values={createDefaultValues()}
        setValue={setValue}
        optionDefinitions={createOptionDefinitions()}
      />,
    )
    // Radix Select: click trigger, then click option from portal
    const triggers = document.querySelectorAll('[role="combobox"]')
    fireEvent.pointerDown(triggers[0]!, { button: 0 })
    fireEvent.click(triggers[0]!)
    const option = screen.getByRole('option', { name: 'Red' })
    fireEvent.pointerDown(option)
    fireEvent.click(option)
    expect(setValue).toHaveBeenCalledWith('optionValues', { color: 'Red' })
  })
})

describe('VariantDimensionsSection', () => {
  it('renders dimension inputs for width, height, depth, weight', () => {
    const setValue = jest.fn()
    render(<VariantDimensionsSection values={createDefaultValues()} setValue={setValue} />)
    expect(screen.getByText('Width')).toBeInTheDocument()
    expect(screen.getByText('Height')).toBeInTheDocument()
    expect(screen.getByText('Depth')).toBeInTheDocument()
    expect(screen.getByText('Weight')).toBeInTheDocument()
  })

  it('renders unit selects for size and weight units', () => {
    const setValue = jest.fn()
    render(<VariantDimensionsSection values={createDefaultValues()} setValue={setValue} />)
    expect(screen.getByText('Size unit')).toBeInTheDocument()
    expect(screen.getByText('Weight unit')).toBeInTheDocument()
  })

  it('calls setValue with updated metadata when dimension input changes', () => {
    const setValue = jest.fn()
    const metadata = { dimensions: { width: 10, height: 20 } }
    render(<VariantDimensionsSection values={createDefaultValues({ metadata })} setValue={setValue} />)
    const widthInput = screen.getAllByPlaceholderText('0')[0]
    fireEvent.change(widthInput, { target: { value: '15' } })
    expect(setValue).toHaveBeenCalledWith(
      'metadata',
      expect.objectContaining({
        dimensions: expect.objectContaining({ width: 15 }),
      }),
    )
  })
})

describe('VariantPricesSection', () => {
  beforeEach(() => {
    mockLocale = 'en'
  })

  it('renders price inputs for each price kind', () => {
    const setValue = jest.fn()
    render(
      <VariantPricesSection
        values={createDefaultValues()}
        setValue={setValue}
        priceKinds={createPriceKinds()}
        taxRates={createTaxRates()}
      />,
    )
    expect(screen.getByText('Retail')).toBeInTheDocument()
    expect(screen.getByText('Wholesale')).toBeInTheDocument()
  })

  it('renders empty state when no price kinds are configured', () => {
    const setValue = jest.fn()
    render(
      <VariantPricesSection values={createDefaultValues()} setValue={setValue} priceKinds={[]} taxRates={createTaxRates()} />,
    )
    expect(screen.getByText('No price kinds configured yet.')).toBeInTheDocument()
  })

  it('renders tax rate select with options', () => {
    const setValue = jest.fn()
    render(
      <VariantPricesSection
        values={createDefaultValues()}
        setValue={setValue}
        priceKinds={createPriceKinds()}
        taxRates={createTaxRates()}
      />,
    )
    // Radix Select renders triggers as <button role="combobox">
    const triggers = document.querySelectorAll('[role="combobox"]')
    expect(triggers.length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('No tax override')).toBeInTheDocument()
  })

  it.each(['9.99', '149,99', '0,123456789012345678', '', '12,3,4'])('preserves the typed price amount %s', (amount) => {
    const setValue = jest.fn()
    render(
      <VariantPricesSection
        values={createDefaultValues({ prices: {
          'pk-1': { priceKindId: 'pk-1', amount: '1', displayMode: 'excluding-tax' },
        } })}
        setValue={setValue}
        priceKinds={createPriceKinds()}
        taxRates={createTaxRates()}
      />,
    )
    const priceInputs = screen.getAllByPlaceholderText('0.00')
    fireEvent.change(priceInputs[0], { target: { value: amount } })
    expect(setValue).toHaveBeenCalledWith(
      'prices',
      expect.objectContaining({
        'pk-1': expect.objectContaining({ amount, priceKindId: 'pk-1' }),
      }),
    )
  })

  it('shows and associates the submitted error only with invalid price fields, then clears it after correction', () => {
    const values = createDefaultValues({
      prices: {
        'pk-1': { priceKindId: 'pk-1', amount: '12,3,4', displayMode: 'excluding-tax' },
        'pk-2': { priceKindId: 'pk-2', amount: '149,99', displayMode: 'including-tax' },
      },
    })
    const props = {
      values,
      setValue: jest.fn(),
      priceKinds: createPriceKinds(),
      taxRates: createTaxRates(),
      errors: { prices: 'Provide a valid non-negative price.' },
    }
    const { rerender } = render(<VariantPricesSection {...props} showHeader={false} embedded />)
    const retailInput = screen.getByLabelText('Retail')
    const wholesaleInput = screen.getByLabelText('Wholesale')
    expect(screen.getByRole('alert')).toHaveTextContent(props.errors.prices)
    expect(retailInput).toHaveAttribute('aria-invalid', 'true')
    expect(retailInput).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    expect(wholesaleInput).not.toHaveAttribute('aria-invalid')
    rerender(<VariantPricesSection {...props} values={{
      ...values,
      prices: { ...values.prices, 'pk-1': { ...values.prices['pk-1'], amount: '12,34' } },
    }} showHeader={false} embedded />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(retailInput).not.toHaveAttribute('aria-invalid')
  })

  it('formats saved prices and empty placeholders in the active locale and currency precision', () => {
    mockLocale = 'pl'
    const setValue = jest.fn()
    render(
      <VariantPricesSection
        values={createDefaultValues({
          prices: {
            'pk-1': { priceKindId: 'pk-1', amount: '246.0000', currencyCode: 'PLN', displayMode: 'excluding-tax' },
          },
        })}
        setValue={setValue}
        priceKinds={[
          { id: 'pk-1', code: 'retail', title: 'Retail', currencyCode: 'PLN', displayMode: 'excluding-tax' },
          { id: 'pk-2', code: 'kwd', title: 'Kuwait', currencyCode: 'KWD', displayMode: 'including-tax' },
          { id: 'pk-3', code: 'jpy', title: 'Japan', currencyCode: 'JPY', displayMode: 'excluding-tax' },
        ]}
        taxRates={createTaxRates()}
      />,
    )
    const retailInput = screen.getByLabelText<HTMLInputElement>('Retail')
    const kwdInput = screen.getByLabelText<HTMLInputElement>('Kuwait')
    const jpyInput = screen.getByLabelText<HTMLInputElement>('Japan')
    expect(retailInput.value).toBe('246,00')
    expect(retailInput.placeholder).toBe('0,00')
    expect(kwdInput.value).toBe('')
    expect(kwdInput.placeholder).toBe('0,000')
    expect(jpyInput.value).toBe('')
    expect(jpyInput.placeholder).toBe('0')
    expect(setValue).not.toHaveBeenCalled()
  })

  it('disables price inputs and tax override selector and shows read-only hint when readOnly is true', () => {
    const setValue = jest.fn()
    render(
      <VariantPricesSection
        values={createDefaultValues({
          prices: {
            'pk-1': { priceKindId: 'pk-1', amount: '123.45', currencyCode: 'EUR', displayMode: 'excluding-tax' },
          },
        })}
        setValue={setValue}
        priceKinds={createPriceKinds()}
        taxRates={createTaxRates()}
        readOnly
      />,
    )
    expect(screen.getByText('You can view prices, but you do not have permission to change them.')).toBeInTheDocument()
    const retailInput = screen.getByLabelText<HTMLInputElement>('Retail')
    expect(retailInput.value).toBe('123.45')
    expect(retailInput).toBeDisabled()
    expect(retailInput).toHaveAttribute('readonly')
    const taxTrigger = document.querySelector('[role="combobox"]')
    expect(taxTrigger).toBeDisabled()
    fireEvent.change(retailInput, { target: { value: '77' } })
    expect(setValue).not.toHaveBeenCalled()
  })
})

describe('VariantPricesSection Omnibus row', () => {
  it('renders the Omnibus row for a saved price without a channel selector', () => {
    mockOmnibusRowProps.length = 0
    render(
      <VariantPricesSection
        values={createDefaultValues({
          id: 'variant-1',
          prices: { 'pk-1': { priceKindId: 'pk-1', priceId: 'price-1', amount: '10', currencyCode: 'eur', displayMode: 'excluding-tax' } },
        })}
        setValue={jest.fn()}
        priceKinds={createPriceKinds()}
        taxRates={createTaxRates()}
      />,
    )
    expect(screen.getAllByTestId('omnibus-row')).toHaveLength(1)
    expect(mockOmnibusRowProps.at(-1)).toEqual(
      expect.objectContaining({ variantId: 'variant-1', priceKindId: 'pk-1', currencyCode: 'eur', channelSelectable: false }),
    )
  })
})

describe('VariantMediaSection', () => {
  it('renders the media label once and hides the nested ProductMediaManager label by default', () => {
    const setValue = jest.fn()
    render(<VariantMediaSection values={createDefaultValues()} setValue={setValue} />)
    expect(screen.getAllByText('Media')).toHaveLength(1)
    expect(screen.getByTestId('product-media-manager')).toHaveAttribute('data-show-label', 'false')
  })

  it('omits both its own label and the nested ProductMediaManager label when showLabel is false', () => {
    const setValue = jest.fn()
    render(<VariantMediaSection values={createDefaultValues()} setValue={setValue} showLabel={false} />)
    expect(screen.queryByText('Media')).not.toBeInTheDocument()
    expect(screen.getByTestId('product-media-manager')).toHaveAttribute('data-show-label', 'false')
  })
})

describe('VariantBuilder (full)', () => {
  it('renders all section components together', () => {
    const setValue = jest.fn()
    render(
      <VariantBuilder
        values={createDefaultValues()}
        setValue={setValue}
        errors={{}}
        optionDefinitions={createOptionDefinitions()}
        priceKinds={createPriceKinds()}
        taxRates={createTaxRates()}
      />,
    )
    expect(screen.getByPlaceholderText('e.g., Blue / Small')).toBeInTheDocument()
    expect(screen.getByText('Color')).toBeInTheDocument()
    expect(screen.getByText('Width')).toBeInTheDocument()
    expect(screen.getByText('Retail')).toBeInTheDocument()
    expect(screen.getByTestId('product-media-manager')).toBeInTheDocument()
    expect(screen.getByTestId('metadata-editor')).toBeInTheDocument()
  })
})
