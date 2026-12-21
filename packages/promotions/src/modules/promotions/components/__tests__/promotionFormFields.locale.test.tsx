/** @jest-environment jsdom */

import * as React from 'react'
import { describe, expect, it, jest } from '@jest/globals'
import { fireEvent, screen } from '@testing-library/react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { createPromotionFormFields } from '../promotionFormFields'

const budgetHint = 'Optional spend cap for this promotion. Setting it requires a budget currency.'

function BudgetField({ error, onChange }: { error?: string; onChange?: (value: unknown) => void }) {
  const t = useT()
  const field = createPromotionFormFields(t).find(({ id }) => id === 'maxBudget')
  const [value, setValue] = React.useState<unknown>('1500.50')
  if (!field || field.type !== 'custom') throw new Error('[internal] Expected the custom max-budget renderer')

  return (
    <>
      <span id="budget-label">{field.label}</span>
      {field.component({
        id: field.id,
        labelId: 'budget-label',
        value,
        error,
        setValue: (next) => {
          setValue(next)
          onChange?.(next)
        },
      })}
      <p>{field.description}</p>
      {error && <p role="alert">{error}</p>}
    </>
  )
}

describe('promotion max-budget renderer', () => {
  it('names the localized input from its label and announces the visible budget hint', () => {
    const onChange = jest.fn()
    renderWithProviders(<BudgetField onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Max budget' })

    expect(input).toHaveValue('1500,50')
    expect(input).toHaveAccessibleName('Max budget')
    expect(input).toHaveAccessibleDescription(budgetHint)
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(screen.getAllByText(budgetHint)).toHaveLength(1)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('announces the current error with the hint and removes the invalid state when corrected', () => {
    const error = 'Budget currency is required'
    const { rerender } = renderWithProviders(<BudgetField />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Max budget' })

    rerender(<BudgetField error={error} />)
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription(`${error} ${budgetHint}`)
    expect(screen.getAllByText(budgetHint)).toHaveLength(1)
    expect(screen.getAllByText(error)).toHaveLength(1)

    rerender(<BudgetField />)
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(input).toHaveAccessibleDescription(budgetHint)
  })

  it('forwards a typed comma budget to form state without normalization or extra blur writes', () => {
    const onChange = jest.fn()
    renderWithProviders(<BudgetField onChange={onChange} />, { locale: 'pl' })
    const input = screen.getByRole('textbox', { name: 'Max budget' })

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '1500,750' } })
    fireEvent.blur(input)

    expect(input).toHaveValue('1500,750')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenLastCalledWith('1500,750')
    expect(input).toHaveAccessibleDescription(budgetHint)
  })
})
