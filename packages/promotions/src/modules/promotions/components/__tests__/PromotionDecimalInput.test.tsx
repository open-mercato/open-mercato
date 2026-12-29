/** @jest-environment jsdom */

import * as React from 'react'
import { describe, expect, it, jest } from '@jest/globals'
import { fireEvent, screen } from '@testing-library/react'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { PromotionDecimalInput } from '../PromotionDecimalInput'

function ControlledInput({ onChange }: { onChange: (value: string) => void }) {
  const [value, setValue] = React.useState('10.50')
  return (
    <PromotionDecimalInput
      aria-label="Amount"
      value={value}
      onChange={(next) => {
        setValue(next)
        onChange(next)
      }}
    />
  )
}

function LocaleInput({ locale, value }: { locale: Locale; value: string }) {
  return (
    <I18nProvider locale={locale} dict={{}}>
      <PromotionDecimalInput aria-label="Amount" value={value} onChange={() => {}} />
    </I18nProvider>
  )
}

describe('PromotionDecimalInput', () => {
  it.each([
    ['pl', '-1234,500'],
    ['en', '-1234.500'],
  ] as const)('redisplays a canonical value in %s without changing its sign or scale', (locale, expected) => {
    const onChange = jest.fn()
    renderWithProviders(<PromotionDecimalInput aria-label="Amount" value="-1234.500" onChange={onChange} />, { locale })

    expect(screen.getByRole('textbox', { name: 'Amount' })).toHaveValue(expected)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('preserves every digit beyond floating-point precision', () => {
    renderWithProviders(
      <PromotionDecimalInput aria-label="Amount" value="9007199254740993.123456789012345678900" onChange={() => {}} />,
      { locale: 'pl' },
    )

    expect(screen.getByRole('textbox', { name: 'Amount' })).toHaveValue('9007199254740993,123456789012345678900')
  })

  it('forwards comma decimals and invalid mixed separators unchanged', () => {
    const onChange = jest.fn()
    renderWithProviders(<ControlledInput onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Amount' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '10,5' } })
    expect(input).toHaveValue('10,5')
    expect(onChange).toHaveBeenLastCalledWith('10,5')
    fireEvent.change(input, { target: { value: '1,500.50' } })
    fireEvent.blur(input)

    expect(input).toHaveValue('1,500.50')
    expect(onChange).toHaveBeenLastCalledWith('1,500.50')
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('keeps partial input, an empty value and invalid text without inserting zero', () => {
    const onChange = jest.fn()
    renderWithProviders(<ControlledInput onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Amount' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '10,' } })
    expect(input).toHaveValue('10,')
    expect(onChange).toHaveBeenLastCalledWith('10,')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('')
    expect(onChange).toHaveBeenLastCalledWith('')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'invalid' } })
    fireEvent.blur(input)
    expect(input).toHaveValue('invalid')
    expect(onChange).toHaveBeenLastCalledWith('invalid')
  })

  it('localizes a typed dot decimal on blur without rewriting the value sent to its owner', () => {
    const onChange = jest.fn()
    renderWithProviders(<ControlledInput onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Amount' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '10.500' } })
    expect(input).toHaveValue('10.500')
    fireEvent.blur(input)

    expect(input).toHaveValue('10,500')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenLastCalledWith('10.500')
  })

  it('synchronizes canonical prop and locale changes while unfocused', () => {
    const { rerender } = renderWithProviders(<LocaleInput locale="pl" value="12.50" />)
    const input = screen.getByRole('textbox', { name: 'Amount' })

    expect(input).toHaveValue('12,50')
    rerender(<LocaleInput locale="en" value="98.750" />)
    expect(input).toHaveValue('98.750')
    rerender(<LocaleInput locale="pl" value="98.750" />)
    expect(input).toHaveValue('98,750')
  })

  it('keeps the focused draft and caret through prop changes and synchronizes on blur', () => {
    const { rerender } = renderWithProviders(<LocaleInput locale="pl" value="12.50" />)
    const input = screen.getByRole('textbox', { name: 'Amount' }) as HTMLInputElement

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '12,' } })
    input.setSelectionRange(1, 1)
    rerender(<LocaleInput locale="en" value="98.750" />)

    expect(input).toHaveValue('12,')
    expect(input.selectionStart).toBe(1)
    fireEvent.blur(input)
    expect(input).toHaveValue('98.750')
  })

  it('forwards the input ref, accessible attributes and standard handlers', () => {
    const ref = React.createRef<HTMLInputElement>()
    const onFocus = jest.fn()
    const onBlur = jest.fn()
    const onKeyDown = jest.fn()
    const { rerender } = renderWithProviders(
      <PromotionDecimalInput
        ref={ref}
        id="budget"
        aria-label="Amount"
        aria-describedby="budget-help"
        autoFocus
        value="12.50"
        onChange={() => {}}
        onFocus={onFocus}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />,
      { locale: 'pl' },
    )
    const input = screen.getByRole('textbox', { name: 'Amount' })

    expect(ref.current).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(input).toHaveAttribute('id', 'budget')
    expect(input).toHaveAttribute('aria-describedby', 'budget-help')
    expect(input).toHaveAttribute('inputmode', 'decimal')
    expect(onFocus).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onKeyDown).toHaveBeenCalledTimes(1)
    fireEvent.blur(input)
    expect(onBlur).toHaveBeenCalledTimes(1)

    rerender(<PromotionDecimalInput aria-label="Amount" value="12.50" onChange={() => {}} disabled />)
    expect(screen.getByRole('textbox', { name: 'Amount' })).toBeDisabled()
  })
})
