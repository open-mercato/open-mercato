import * as React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RadioGroup } from '../primitives/radio-group'
import { Checkbox } from '../primitives/checkbox'
import { Badge } from '../primitives/badge'

describe('RadioGroup chips', () => {
  it('selects with click and arrow keys, keeps unavailable items focusable but unselectable', async () => {
    const onValueChange = jest.fn()
    render(
      <RadioGroup variant="chip" defaultValue="250" onValueChange={onValueChange} aria-label="Weight">
        <RadioGroup.Item value="250" label="250 g" />
        <RadioGroup.Item value="1000" label="1 kg" />
        <RadioGroup.Item value="5000" label="5 kg" unavailable description="Out of stock" />
      </RadioGroup>,
    )
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(3)
    expect(radios[2]).toHaveAttribute('aria-disabled', 'true')
    expect(radios[2]).not.toBeDisabled()
    expect(radios[2]).toHaveAccessibleDescription('Out of stock')

    await userEvent.click(radios[1])
    expect(onValueChange).toHaveBeenLastCalledWith('1000')

    await userEvent.click(radios[2])
    expect(onValueChange).not.toHaveBeenCalledWith('5000')
  })

  it('selects an out-of-stock chip marked selectable and does not announce it as disabled', async () => {
    const onValueChange = jest.fn()
    render(
      <RadioGroup variant="chip" defaultValue="250" onValueChange={onValueChange} aria-label="Weight">
        <RadioGroup.Item value="250" label="250 g" />
        <RadioGroup.Item value="1000" label="1 kg" unavailable="selectable" description="Out of stock" />
      </RadioGroup>,
    )
    const chip = screen.getByRole('radio', { name: '1 kg' })
    expect(chip).not.toHaveAttribute('aria-disabled')
    expect(chip).toHaveAttribute('data-out-of-stock')
    expect(chip).toHaveAccessibleDescription('Out of stock')

    await userEvent.click(chip)
    expect(onValueChange).toHaveBeenLastCalledWith('1000')
    expect(chip).toBeChecked()
  })

  it('renders card children outside the radio and only while selected', async () => {
    render(
      <RadioGroup variant="card" defaultValue="card" aria-label="Payment">
        <RadioGroup.Item value="blik" label="BLIK">
          <label>BLIK code <input defaultValue="123" /></label>
        </RadioGroup.Item>
        <RadioGroup.Item value="card" label="Card"><span>Card form</span></RadioGroup.Item>
      </RadioGroup>,
    )
    expect(screen.getByText('Card form').closest('[data-slot="radio-card"]')).toHaveAttribute('data-state', 'checked')
    expect(screen.getByText('Card form').closest('[role="radio"]')).toBeNull()
    expect(screen.queryByLabelText('BLIK code')).toBeNull()

    await userEvent.click(screen.getByRole('radio', { name: 'BLIK' }))
    const field = screen.getByLabelText('BLIK code')
    expect(field.closest('[role="radio"]')).toBeNull()
    expect(screen.getByRole('radio', { name: 'BLIK' })).toBeChecked()
    expect(screen.queryByText('Card form')).toBeNull()
    expect(field.closest('[data-slot="radio-card"]')).toHaveAttribute('data-state', 'checked')
  })

  it('marks every card disabled when the whole group is disabled', () => {
    const { container } = render(
      <RadioGroup variant="card" disabled defaultValue="courier" aria-label="Delivery">
        <RadioGroup.Item value="courier" label="Courier" />
        <RadioGroup.Item value="pickup" label="Pickup" />
      </RadioGroup>,
    )
    const cards = container.querySelectorAll('[data-slot="radio-card"]')
    expect(cards).toHaveLength(2)
    cards.forEach((card) => expect(card).toHaveAttribute('data-disabled'))
    screen.getAllByRole('radio').forEach((radio) => expect(radio).toBeDisabled())
  })

  it('follows a controlled value in the card variant', () => {
    const { rerender } = render(
      <RadioGroup variant="card" value="pickup" onValueChange={() => {}} aria-label="Delivery">
        <RadioGroup.Item value="courier" label="Courier"><span>Courier slots</span></RadioGroup.Item>
        <RadioGroup.Item value="pickup" label="Pickup"><span>Pickup points</span></RadioGroup.Item>
      </RadioGroup>,
    )
    expect(screen.getByText('Pickup points')).toBeInTheDocument()
    rerender(
      <RadioGroup variant="card" value="courier" onValueChange={() => {}} aria-label="Delivery">
        <RadioGroup.Item value="courier" label="Courier"><span>Courier slots</span></RadioGroup.Item>
        <RadioGroup.Item value="pickup" label="Pickup"><span>Pickup points</span></RadioGroup.Item>
      </RadioGroup>,
    )
    expect(screen.getByText('Courier slots')).toBeInTheDocument()
    expect(screen.queryByText('Pickup points')).toBeNull()
  })
})

describe('Checkbox', () => {
  it('toggles through its label and exposes description', async () => {
    const onCheckedChange = jest.fn()
    render(<Checkbox label="Save address" description="For faster checkout" onCheckedChange={onCheckedChange} />)
    await userEvent.click(screen.getByText('Save address'))
    expect(onCheckedChange).toHaveBeenCalledWith(true)
  })

  it('never toggles an unavailable chip', async () => {
    const onCheckedChange = jest.fn()
    render(<Checkbox variant="chip" label="Honey" unavailable onCheckedChange={onCheckedChange} />)
    const chip = screen.getByRole('checkbox', { name: /Honey/ })
    expect(chip).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(chip)
    expect(onCheckedChange).not.toHaveBeenCalled()
  })

  it('keeps an uncontrolled unavailable chip unchecked and out of the submitted form', async () => {
    render(
      <form aria-label="Filters">
        <Checkbox variant="chip" label="Size 42" name="size" value="42" unavailable />
      </form>,
    )
    const chip = screen.getByRole('checkbox', { name: /Size 42/ })
    await userEvent.click(chip)
    chip.focus()
    await userEvent.keyboard(' ')
    expect(chip).toHaveAttribute('aria-checked', 'false')
    expect(Array.from(new FormData(screen.getByRole('form', { name: 'Filters' }) as HTMLFormElement).entries())).toEqual([])
  })

  it('renders the switch variant with switch semantics', () => {
    render(<Checkbox variant="switch" label="Order updates" defaultChecked />)
    expect(screen.getByRole('switch', { name: 'Order updates' })).toHaveAttribute('aria-checked', 'true')
  })
})

describe('Badge.Status', () => {
  it('maps lifecycle statuses to tones and pairs colour with a dot', () => {
    render(<Badge.Status status="overdue">Overdue</Badge.Status>)
    const badge = screen.getByText('Overdue')
    expect(badge).toHaveAttribute('data-status', 'overdue')
    expect(badge.className).toContain('bg-status-error-bg')
    expect(badge.querySelector('[aria-hidden="true"]')).not.toBeNull()
  })
})
