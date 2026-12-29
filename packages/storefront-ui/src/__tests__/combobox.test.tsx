import * as React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Combobox, type ComboboxItem, type ComboboxProps } from '../primitives/combobox'

const items: ComboboxItem[] = [{ id: 'coffee', label: 'Coffee' }, { id: 'tea', label: 'Tea' }]

function Search({ onSelect, tone }: { onSelect?: (item: ComboboxItem) => void; tone?: ComboboxProps['tone'] }) {
  const [value, setValue] = React.useState('')
  return <Combobox label="Search" tone={tone} value={value} onValueChange={setValue} items={value ? items : []} onSelect={onSelect ?? (() => {})} />
}

describe('Combobox', () => {
  it('opens the list while typing and selects the active option with Enter', async () => {
    const onSelect = jest.fn()
    render(<Search onSelect={onSelect} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    await userEvent.type(input, 'c')
    expect(input).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getAllByRole('option')).toHaveLength(2)
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(items[0])
    expect(input).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps the bordered field by default', () => {
    render(<Search />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    expect(input).toHaveClass('border-input', 'bg-background')
  })

  it('renders a filled field without a border for the quiet and inverse tones', () => {
    const quiet = render(<Search tone="quiet" />)
    expect(screen.getByRole('combobox', { name: 'Search' })).toHaveClass('border-transparent', 'bg-sf-surface')
    expect(screen.getByRole('combobox', { name: 'Search' })).not.toHaveClass('border-input')
    quiet.unmount()
    render(<Search tone="inverse" />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    expect(input).toHaveClass('border-transparent', 'bg-sf-primary-soft', 'text-primary-foreground')
    expect(input).not.toHaveClass('bg-background', 'text-foreground')
  })

  function Harness({ onSelect, footer, list = items }: { onSelect?: (item: ComboboxItem) => void; footer?: React.ReactNode; list?: ComboboxItem[] }) {
    const [value, setValue] = React.useState('c')
    return (
      <>
        <Combobox label="Search" value={value} onValueChange={setValue} items={list} footer={footer} onSelect={onSelect ?? (() => {})} />
        <button type="button">After</button>
      </>
    )
  }

  it('forgets the active option on Escape so Enter cannot pick a hidden one', async () => {
    const onSelect = jest.fn()
    render(<Harness onSelect={onSelect} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    await userEvent.click(input)
    await userEvent.keyboard('{ArrowDown}')
    expect(input).toHaveAttribute('aria-activedescendant')
    await userEvent.keyboard('{Escape}')
    expect(input).toHaveAttribute('aria-expanded', 'false')
    expect(input).not.toHaveAttribute('aria-activedescendant')
    await userEvent.keyboard('{Enter}')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('closes when focus leaves the widget', async () => {
    render(<Harness />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    await userEvent.click(input)
    expect(input).toHaveAttribute('aria-expanded', 'true')
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
    expect(input).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps the list open while focus moves into the footer', async () => {
    render(<Harness footer={<button type="button">See all results</button>} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    await userEvent.click(input)
    await userEvent.tab()
    expect(screen.getByRole('button', { name: 'See all results' })).toHaveFocus()
    expect(input).toHaveAttribute('aria-expanded', 'true')
    await userEvent.tab()
    expect(input).toHaveAttribute('aria-expanded', 'false')
  })

  it('moves through grouped options in the order they are shown', async () => {
    const onSelect = jest.fn()
    const grouped: ComboboxItem[] = [
      { id: 'kenya', label: 'Kenya', group: 'Coffee' },
      { id: 'grinder', label: 'Grinder', group: 'Equipment' },
      { id: 'colombia', label: 'Colombia', group: 'Coffee' },
    ]
    render(<Harness onSelect={onSelect} list={grouped} />)
    const input = screen.getByRole('combobox', { name: 'Search' })
    await userEvent.click(input)
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Kenya', 'Colombia', 'Grinder'])
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(onSelect).toHaveBeenCalledWith(grouped[2])
  })
})
