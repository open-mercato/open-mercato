/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { PromptComposer } from '../v2/PromptComposer'

function Host({ onSubmit, suggestion, busy }: { onSubmit: () => void; suggestion?: string; busy?: boolean }) {
  const [value, setValue] = React.useState('')
  return (
    <PromptComposer
      value={value}
      onValueChange={setValue}
      onSubmit={onSubmit}
      placeholder="Ask about your data"
      ariaLabel="Question"
      submitLabel="Show me"
      canSubmit={value.trim().length >= 3}
      suggestion={suggestion}
      enterHint="Enter"
      busy={busy}
    />
  )
}

describe('PromptComposer', () => {
  it('keeps submit disabled until there is something to send, then submits on Enter', () => {
    const onSubmit = jest.fn()
    renderWithProviders(<Host onSubmit={onSubmit} />)
    const field = screen.getByRole('textbox', { name: 'Question' })
    const submit = screen.getByRole('button', { name: 'Show me' })
    expect(submit).toBeDisabled()

    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(field, { target: { value: 'weekly instead of daily' } })
    expect(submit).toBeEnabled()
    expect(screen.getByText('Enter')).toBeInTheDocument()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('fills an empty field with the suggestion on Tab and leaves typed text alone', () => {
    renderWithProviders(<Host onSubmit={jest.fn()} suggestion="How are sales going?" />)
    const field = screen.getByRole('textbox', { name: 'Question' })
    expect(screen.getByText('Tab')).toBeInTheDocument()

    fireEvent.keyDown(field, { key: 'Tab' })
    expect(field).toHaveValue('How are sales going?')
    expect(screen.queryByText('Tab')).toBeNull()
  })

  it('locks the field and the button while a request runs', () => {
    const onSubmit = jest.fn()
    renderWithProviders(<Host onSubmit={onSubmit} busy />)
    expect(screen.getByRole('textbox', { name: 'Question' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Show me' })).toBeDisabled()
  })
})
