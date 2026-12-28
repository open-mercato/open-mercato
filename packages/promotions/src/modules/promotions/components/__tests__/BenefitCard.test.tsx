/**
 * @jest-environment jsdom
 *
 * Step 8.8 (QA F8, F4): `BenefitCard`'s benefit-type picker had the same
 * `ComboboxInput` bug as `RuleCard`'s rule-type picker (QA F5) — pre-filled with the
 * selected type's own label, filtering the suggestion list down to one match. A
 * benefit meant to be `cart_discount` could silently stay `product_discount` because
 * the tester never saw the other options. This pins the `Select` swap: opening the
 * picker lists every shipped benefit type, and choosing one calls
 * `onTypeChange` with the right value.
 *
 * It also covers the `LabelsEditor` locale picker (QA F4): the free-text locale
 * `Input` (which silently accepted a typo like `eng`) is now a `Select` constrained to
 * the served locale set from the i18n context, deduplicated against locales the benefit
 * already carries a row for.
 */
import * as React from 'react'
import { fireEvent, screen, within, waitFor } from '@testing-library/react'
import { DndContext } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { BenefitCard } from '../BenefitCard'
import polish from '../../i18n/pl.json'
import {
  createEmptyBenefit,
  createEmptyGroup,
  toServerTree,
  BENEFIT_TYPE_OPTIONS,
  type BenefitTypeId,
  type LocalBenefitNode,
} from '../ruleTreeTypes'

const SERVED_LOCALES = ['en', 'pl', 'es']

beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => undefined
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined
})

function Harness({
  onTypeChange,
  onLabelsChange,
  initialBenefit,
  onConfigChange,
}: {
  onTypeChange?: (next: BenefitTypeId) => void
  onLabelsChange?: (next: Record<string, string>) => void
  initialBenefit?: LocalBenefitNode
  onConfigChange?: (next: Record<string, unknown>) => void
}) {
  const [benefit, setBenefit] = React.useState(() => initialBenefit ?? createEmptyBenefit(0))
  return (
    <DndContext>
      <SortableContext items={[benefit.clientId]} strategy={verticalListSortingStrategy}>
        <BenefitCard
          benefit={benefit}
          onTypeChange={(next) => {
            onTypeChange?.(next)
            setBenefit((current) => ({ ...current, benefitType: next }))
          }}
          onAppliesToChange={() => {}}
          onConfigChange={(next) => {
            onConfigChange?.(next)
            setBenefit((current) => ({ ...current, config: next }))
          }}
          onLabelsChange={(next) => {
            onLabelsChange?.(next)
            setBenefit((current) => ({ ...current, labels: next }))
          }}
          onDelete={() => {}}
        />
      </SortableContext>
    </DndContext>
  )
}

function openBenefitTypePicker() {
  const label = screen.getByText('Benefit type').closest('label') as HTMLElement
  fireEvent.click(within(label).getByRole('combobox'))
  return label
}

describe('BenefitCard benefit-type picker', () => {
  it('lists every shipped benefit type when opened', async () => {
    renderWithProviders(<Harness />)
    openBenefitTypePicker()

    await waitFor(() => {
      expect(screen.getAllByRole('option')).toHaveLength(BENEFIT_TYPE_OPTIONS.length)
    })
    expect(screen.getByRole('option', { name: 'Cart discount' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Tiered discount' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Delivery discount' })).toBeInTheDocument()
  })

  it('calls onTypeChange with the selected benefit type', async () => {
    const onTypeChange = jest.fn()
    renderWithProviders(<Harness onTypeChange={onTypeChange} />)
    openBenefitTypePicker()

    await waitFor(() => expect(screen.getByRole('option', { name: 'Cart discount' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('option', { name: 'Cart discount' }))

    expect(onTypeChange).toHaveBeenCalledWith('cart_discount')
  })
})

describe('BenefitCard delivery discount', () => {
  it('offers only the whole order as target, shows no limits row, and echoes the delivery charge', () => {
    const benefit = createEmptyBenefit(0, 'delivery_discount')
    benefit.config = { ...benefit.config, deliveryMethodCode: 'standard', discountType: 'percentage', value: '10' }
    renderWithProviders(<Harness initialBenefit={benefit} />)

    expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual(['Whole order'])
    expect(screen.queryByText('Limits')).not.toBeInTheDocument()
    expect(screen.getByText('Delivery method code')).toBeInTheDocument()
    expect(screen.getByText('The code of a sales shipping method, as checkout sends it.')).toBeInTheDocument()
    expect(screen.getByText('10% off — the delivery charge')).toBeInTheDocument()
  })
})

describe('BenefitCard labels editor locale picker', () => {
  it('immediately shows a buyer-facing label input in the current supported locale without mutating on mount', async () => {
    const onLabelsChange = jest.fn()
    renderWithProviders(<Harness onLabelsChange={onLabelsChange} />, {
      locale: 'en',
      supportedLocales: SERVED_LOCALES,
    })

    // A new benefit starts with no labels, so the Labels section auto-expands with a
    // virtual row in the active interface locale and does not dirty state on render.
    expect(onLabelsChange).not.toHaveBeenCalled()
    const input = screen.getByRole('textbox', { name: 'Promotion name shown to the buyer' })
    expect(input).toHaveValue('')
    expect(input).toHaveAttribute('aria-required', 'true')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('placeholder', 'e.g. 10% off your order')
    expect(screen.getByText('Shown to buyers in the cart and checkout, e.g. 10% off your order.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'At least one label is required before this benefit can be saved.',
    )

    // Typing into the immediately visible row writes the default locale entry and clears the error.
    fireEvent.change(input, { target: { value: '10% off your order' } })
    expect(onLabelsChange).toHaveBeenCalledWith({ en: '10% off your order' })
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('preselects the Polish interface locale with localized field name and hint', () => {
    const onLabelsChange = jest.fn()
    renderWithProviders(<Harness onLabelsChange={onLabelsChange} />, {
      locale: 'pl',
      dict: polish,
      supportedLocales: SERVED_LOCALES,
    })

    expect(onLabelsChange).not.toHaveBeenCalled()
    const input = screen.getByRole('textbox', { name: 'Nazwa promocji widoczna dla klienta' })
    expect(input).toHaveValue('')
    expect(input).toHaveAttribute('placeholder', 'np. 10% rabatu na zamówienie')
    expect(
      screen.getByText('Wyświetlana kupującym w koszyku i przy kasie, np. 10% rabatu na zamówienie.'),
    ).toBeInTheDocument()
    expect(screen.getByText('pl')).toBeInTheDocument()
  })

  it('offers only remaining served locales for additional translations, not free text', async () => {
    renderWithProviders(<Harness />, { locale: 'en', supportedLocales: SERVED_LOCALES })

    // `en` is already shown in the initial virtual row, so the picker only lists additional locales.
    const localeLabel = screen.getByText('Locale code (e.g. en)')
    fireEvent.click(localeLabel)

    await waitFor(() => {
      const options = screen.getAllByRole('option').map((option) => option.textContent)
      expect(options).toEqual(['pl', 'es'])
    })
    expect(screen.queryByPlaceholderText('Locale code (e.g. en)')).not.toBeInTheDocument()
  })

  it('adds an additional locale row while preserving the initial row and excludes it afterwards', async () => {
    const onLabelsChange = jest.fn()
    renderWithProviders(<Harness onLabelsChange={onLabelsChange} />, {
      locale: 'en',
      supportedLocales: SERVED_LOCALES,
    })

    fireEvent.click(screen.getByText('Locale code (e.g. en)'))
    await waitFor(() => expect(screen.getByRole('option', { name: 'pl' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('option', { name: 'pl' }))

    fireEvent.click(screen.getByRole('button', { name: 'Add locale' }))
    expect(onLabelsChange).toHaveBeenCalledWith({ en: '', pl: '' })

    fireEvent.click(screen.getByText('Locale code (e.g. en)'))
    await waitFor(() => {
      const options = screen.getAllByRole('option').map((option) => option.textContent)
      expect(options).toEqual(['es'])
    })
  })

  it('omits blank-only secondary locale entries when serializing the rule tree', () => {
    const group = createEmptyGroup(0)
    const benefit = createEmptyBenefit(0)
    benefit.labels = { en: '   ', pl: '10% rabatu' }
    group.benefits = [benefit]

    const serialized = toServerTree(group)
    expect(serialized.benefits[0]?.config.labels).toEqual({ pl: '10% rabatu' })
  })
})

describe('BenefitCard tiered discount', () => {
  it('redisplays persisted tier amounts in Polish without mutating the saved configuration', () => {
    const benefit = createEmptyBenefit(0, 'tiered_discount')
    benefit.config = {
      ...benefit.config,
      tiers: [{ threshold: '1500.50', discountType: 'fixed', value: '10.50' }],
    }
    const onConfigChange = jest.fn()
    renderWithProviders(<Harness initialBenefit={benefit} onConfigChange={onConfigChange} />, { locale: 'pl' })

    expect(screen.getByRole('textbox', { name: 'Threshold (net)' })).toHaveValue('1500,50')
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('10,50')
    expect(onConfigChange).not.toHaveBeenCalled()
  })

  it('preserves the other tier field and keeps empty or invalid drafts for validation', () => {
    const benefit = createEmptyBenefit(0, 'tiered_discount')
    benefit.config = {
      ...benefit.config,
      tiers: [{ threshold: '1500.50', discountType: 'fixed', value: '10.50' }],
    }
    const onConfigChange = jest.fn()
    renderWithProviders(<Harness initialBenefit={benefit} onConfigChange={onConfigChange} />, { locale: 'pl' })
    const threshold = screen.getByRole('textbox', { name: 'Threshold (net)' })
    const value = screen.getByRole('textbox', { name: 'Value' })

    fireEvent.focus(threshold)
    fireEvent.change(threshold, { target: { value: '1600,25' } })
    fireEvent.blur(threshold)
    expect(onConfigChange).toHaveBeenLastCalledWith({
      ...benefit.config,
      tiers: [{ threshold: '1600,25', discountType: 'fixed', value: '10.50' }],
    })
    expect(value).toHaveValue('10,50')

    fireEvent.focus(value)
    fireEvent.change(value, { target: { value: '' } })
    fireEvent.blur(value)
    expect(value).toHaveValue('')
    expect(onConfigChange).toHaveBeenLastCalledWith({
      ...benefit.config,
      tiers: [{ threshold: '1600,25', discountType: 'fixed', value: '' }],
    })

    fireEvent.focus(threshold)
    fireEvent.change(threshold, { target: { value: '1,500.50' } })
    fireEvent.blur(threshold)
    fireEvent.focus(value)
    fireEvent.change(value, { target: { value: 'invalid' } })
    fireEvent.blur(value)
    expect(threshold).toHaveValue('1,500.50')
    expect(value).toHaveValue('invalid')
    expect(onConfigChange).toHaveBeenLastCalledWith({
      ...benefit.config,
      tiers: [{ threshold: '1,500.50', discountType: 'fixed', value: 'invalid' }],
    })
  })

  it('labels the tier threshold as net and explains the basis', () => {
    const benefit = createEmptyBenefit(0, 'tiered_discount')
    renderWithProviders(
      <DndContext>
        <SortableContext items={[benefit.clientId]} strategy={verticalListSortingStrategy}>
          <BenefitCard
            benefit={benefit}
            onTypeChange={() => {}}
            onAppliesToChange={() => {}}
            onConfigChange={() => {}}
            onLabelsChange={() => {}}
            onDelete={() => {}}
          />
        </SortableContext>
      </DndContext>,
    )

    expect(screen.getByText('Threshold (net)')).toBeInTheDocument()
    expect(screen.getByText('Compared with the net amount, before tax.')).toBeInTheDocument()
  })
})

describe('BenefitCard localized echo', () => {
  it('passes the application locale to the percentage and cap echo without mutating config', () => {
    const benefit = createEmptyBenefit(0, 'cart_discount')
    benefit.config = { discountType: 'percentage', value: '10.5', maxDiscount: '2.50' }
    const onConfigChange = jest.fn()
    renderWithProviders(<Harness initialBenefit={benefit} onConfigChange={onConfigChange} />, { locale: 'pl', dict: polish })

    expect(screen.getByText('Rabat 10,5% — całe zamówienie, maks. 2,50')).toBeInTheDocument()
    expect(onConfigChange).not.toHaveBeenCalled()
    expect(benefit.config).toEqual({ discountType: 'percentage', value: '10.5', maxDiscount: '2.50' })
  })
})
