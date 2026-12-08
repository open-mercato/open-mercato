/** @jest-environment jsdom */

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallbackOrParams?: unknown, params?: Record<string, unknown>) => {
    const template = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
    const values = (typeof fallbackOrParams === 'object' ? fallbackOrParams : params) as Record<string, unknown> | undefined
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(values?.[name] ?? ''))
  },
}))

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { AcceptQuoteDialog } from '../AcceptQuoteDialog'

function renderDialog(overrides: Partial<React.ComponentProps<typeof AcceptQuoteDialog>> = {}) {
  const onConfirm = jest.fn()
  const onOpenChange = jest.fn()
  render(
    <AcceptQuoteDialog
      open
      onOpenChange={onOpenChange}
      onConfirm={onConfirm}
      quoteNumber="SQ-1001"
      {...overrides}
    />,
  )
  return { onConfirm, onOpenChange }
}

describe('AcceptQuoteDialog', () => {
  it('names the quote and confirms with the Accept button', () => {
    const { onConfirm } = renderDialog()
    expect(screen.getByText('Accept quote SQ-1001?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept quote' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('confirms with Cmd+Enter and Ctrl+Enter', () => {
    const { onConfirm } = renderDialog()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', ctrlKey: true })
    expect(onConfirm).toHaveBeenCalledTimes(2)
  })

  it('ignores a plain Enter', () => {
    const { onConfirm } = renderDialog()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' })
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('cancels with Escape and with the Cancel button', () => {
    const { onConfirm, onOpenChange } = renderDialog()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    onOpenChange.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('does not confirm twice or close while accepting, and shows the error', () => {
    const { onConfirm, onOpenChange } = renderDialog({ accepting: true, error: 'This quote has expired.' })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter', metaKey: true })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('This quote has expired.')
  })
})
