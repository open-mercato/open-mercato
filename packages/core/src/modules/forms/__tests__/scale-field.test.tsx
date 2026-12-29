/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { ScaleField } from '../runner/ScaleField'

function ControlledScale({ initial = null, onChange }: { initial?: number | null; onChange?: (value: number) => void }) {
  const [value, setValue] = React.useState<number | null>(initial)
  return (
    <ScaleField
      min={0}
      max={10}
      value={value}
      ariaLabel="How likely are you to recommend us?"
      onChange={(next) => {
        setValue(next)
        onChange?.(next)
      }}
    />
  )
}

function darkModeColorOverrides(element: HTMLElement): string[] {
  return element.className.split(/\s+/).filter((token) => /^dark:(bg|text|border)-/.test(token))
}

describe('ScaleField (#12045)', () => {
  it('exposes the buttons as a labelled radio group with one checked value', () => {
    render(<ControlledScale initial={7} />)

    const group = screen.getByRole('radiogroup', { name: 'How likely are you to recommend us?' })
    const radios = screen.getAllByRole('radio')
    expect(group).toContainElement(radios[0])
    expect(radios).toHaveLength(11)
    expect(screen.getByRole('radio', { name: '7' })).toHaveAttribute('aria-checked', 'true')
    expect(radios.filter((radio) => radio.getAttribute('aria-checked') === 'true')).toHaveLength(1)
  })

  it('renders the selected value without dark-mode colour overrides that hide it', () => {
    render(<ControlledScale initial={7} />)

    const selected = screen.getByText('7').closest('button') as HTMLElement
    const unselected = screen.getByText('6').closest('button') as HTMLElement
    expect(darkModeColorOverrides(selected)).toEqual([])
    expect(selected.className).not.toBe(unselected.className)
  })

  it('selects on click and keeps a single tab stop on the selected value', () => {
    const onChange = jest.fn()
    render(<ControlledScale onChange={onChange} />)

    expect(screen.getAllByRole('radio').filter((radio) => radio.tabIndex === 0).map((radio) => radio.textContent)).toEqual(['0'])
    fireEvent.click(screen.getByRole('radio', { name: '4' }))
    expect(onChange).toHaveBeenLastCalledWith(4)
    expect(screen.getByRole('radio', { name: '4' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getAllByRole('radio').filter((radio) => radio.tabIndex === 0).map((radio) => radio.textContent)).toEqual(['4'])
  })

  it('moves and selects with the arrow, Home and End keys, wrapping at the ends', () => {
    const onChange = jest.fn()
    render(<ControlledScale initial={10} onChange={onChange} />)

    fireEvent.keyDown(screen.getByRole('radio', { name: '10' }), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenLastCalledWith(0)
    expect(screen.getByRole('radio', { name: '0' })).toHaveFocus()

    fireEvent.keyDown(screen.getByRole('radio', { name: '0' }), { key: 'ArrowLeft' })
    expect(onChange).toHaveBeenLastCalledWith(10)

    fireEvent.keyDown(screen.getByRole('radio', { name: '10' }), { key: 'Home' })
    expect(onChange).toHaveBeenLastCalledWith(0)

    fireEvent.keyDown(screen.getByRole('radio', { name: '0' }), { key: 'End' })
    expect(onChange).toHaveBeenLastCalledWith(10)
    expect(screen.getByRole('radio', { name: '10' })).toHaveFocus()
  })

  it('does not select anything while disabled', () => {
    const onChange = jest.fn()
    render(<ScaleField min={1} max={5} value={null} onChange={onChange} disabled />)

    screen.getAllByRole('radio').forEach((radio) => expect(radio).toBeDisabled())
    fireEvent.click(screen.getByRole('radio', { name: '3' }))
    expect(onChange).not.toHaveBeenCalled()
  })
})
