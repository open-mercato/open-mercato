/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { RuleFieldInput } from '../RuleFieldInput'
import { BENEFIT_FIELD_SPECS, RULE_FIELD_SPECS, type FieldSpec } from '../ruleFieldSpecs'

const amountSpec = RULE_FIELD_SPECS.order_value[0]
const optionalAmountSpec = BENEFIT_FIELD_SPECS.cart_discount.find(({ key }) => key === 'maxDiscount')!

function ControlledField({ spec, onChange }: { spec: FieldSpec; onChange: (value: unknown) => void }) {
  const [value, setValue] = React.useState<unknown>('10.50')
  return (
    <RuleFieldInput
      spec={spec}
      value={value}
      onChange={(next) => {
        setValue(next)
        onChange(next)
      }}
    />
  )
}

describe('RuleFieldInput decimal fields', () => {
  it('redisplays persisted rule amounts in Polish without changing their exact value', () => {
    const onChange = jest.fn()
    const { rerender } = renderWithProviders(
      <RuleFieldInput spec={amountSpec} value="1500.50" onChange={onChange} />,
      { locale: 'pl' },
    )

    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('1500,50')
    rerender(<RuleFieldInput spec={amountSpec} value="9007199254740993.500" onChange={onChange} />)
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('9007199254740993,500')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps cleared and invalid rule amounts available for server validation instead of coercing zero', () => {
    const onChange = jest.fn()
    renderWithProviders(<ControlledField spec={amountSpec} onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Value' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('')
    expect(onChange).toHaveBeenLastCalledWith('')

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '1,500.50' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('1,500.50')
    expect(onChange).toHaveBeenLastCalledWith('1,500.50')

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'invalid' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('invalid')
    expect(onChange).toHaveBeenLastCalledWith('invalid')
  })

  it('keeps the nullable max-discount contract while localizing its persisted amount', () => {
    const onChange = jest.fn()
    renderWithProviders(<ControlledField spec={optionalAmountSpec} onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Max discount' })

    expect(input).toHaveValue('10,50')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('')
    expect(onChange).toHaveBeenLastCalledWith(null)

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '1,500.50' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('1,500.50')
    expect(onChange).toHaveBeenLastCalledWith('1,500.50')
  })
})
