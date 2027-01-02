/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

import { PriceDisclaimerEditor } from '../tabs/PriceDisclaimerEditor'

function renderEditor(value: string | undefined) {
  const onSave = jest.fn()
  const onDirtyChange = jest.fn()
  render(<PriceDisclaimerEditor value={value} disabled={false} onSave={onSave} onDirtyChange={onDirtyChange} />)
  return { onSave, onDirtyChange, field: screen.getByLabelText('Price disclaimer') as HTMLTextAreaElement }
}

describe('PriceDisclaimerEditor', () => {
  it('saves a trimmed disclaimer and reports the edit until it is saved', () => {
    const { onSave, onDirtyChange, field } = renderEditor(undefined)
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    fireEvent.change(field, { target: { value: '  Net prices ex works.  ' } })
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save disclaimer' }))
    expect(onSave).toHaveBeenCalledWith('Net prices ex works.')
  })

  it('removes the disclaimer when the text is cleared', () => {
    const { onSave, field } = renderEditor('Net prices ex works.')
    fireEvent.change(field, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save disclaimer' }))
    expect(onSave).toHaveBeenCalledWith(undefined)
  })

  it('does not report a saved disclaimer with surrounding spaces as an edit', () => {
    const { field, onDirtyChange } = renderEditor('  Net prices ex works.  ')
    expect(field.value).toBe('Net prices ex works.')
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })

  it('resets the text to the draft value', () => {
    const { field, onDirtyChange } = renderEditor('Net prices ex works.')
    fireEvent.change(field, { target: { value: 'Other' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(field.value).toBe('Net prices ex works.')
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })
})
