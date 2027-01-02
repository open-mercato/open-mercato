/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, string | number>) => {
    const text = fallback ?? key
    return params ? text.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? '')) : text
  },
}))

import { FixedSpecificationEditor } from '../tabs/FixedSpecificationEditor'

type Row = { label: string; value: string }

function renderEditor(rows: Row[], disabled = false) {
  const onSave = jest.fn()
  const onDirtyChange = jest.fn()
  const view = render(<FixedSpecificationEditor rows={rows} disabled={disabled} onSave={onSave} onDirtyChange={onDirtyChange} />)
  return { onSave, onDirtyChange, view }
}

function row(position: number) {
  return screen.getByRole('group', { name: `Line ${position}` })
}

describe('FixedSpecificationEditor', () => {
  it('adds, edits and removes lines and saves them trimmed into the draft', () => {
    const { onSave, onDirtyChange } = renderEditor([{ label: 'Max height', value: '9.5 m' }])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    expect((screen.getByRole('button', { name: 'Save specification' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Add line' }))
    fireEvent.change(within(row(2)).getByLabelText('Label'), { target: { value: ' Engine ' } })
    fireEvent.change(within(row(2)).getByLabelText('Value'), { target: { value: ' 75 kW ' } })
    fireEvent.click(within(row(1)).getByRole('button', { name: 'Remove line 1' }))
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)

    fireEvent.click(screen.getByRole('button', { name: 'Save specification' }))
    expect(onSave).toHaveBeenCalledWith([{ label: 'Engine', value: '75 kW' }])
  })

  it('refuses a line without a label and keeps the typed lines', () => {
    const { onSave } = renderEditor([])
    expect(screen.getByText('No specification lines.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add line' }))
    fireEvent.change(within(row(1)).getByLabelText('Value'), { target: { value: 'Galvanised' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save specification' }))
    expect(onSave).not.toHaveBeenCalled()
    expect(screen.getByText('Enter a label.')).toBeTruthy()
    expect((within(row(1)).getByLabelText('Value') as HTMLInputElement).value).toBe('Galvanised')
  })

  it('moves a missing-label error with its line when an earlier line is removed', () => {
    renderEditor([{ label: 'Colour', value: 'Yellow' }])
    fireEvent.click(screen.getByRole('button', { name: 'Add line' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save specification' }))
    expect(screen.getAllByText('Enter a label.')).toHaveLength(1)
    fireEvent.click(within(row(1)).getByRole('button', { name: 'Remove line 1' }))
    expect(screen.getAllByText('Enter a label.')).toHaveLength(1)
    fireEvent.change(within(row(1)).getByLabelText('Label'), { target: { value: 'Engine' } })
    expect(screen.queryByText('Enter a label.')).toBeNull()
  })

  it('resets local edits to the draft lines', () => {
    const { onDirtyChange } = renderEditor([{ label: 'Colour', value: 'Yellow' }])
    fireEvent.change(within(row(1)).getByLabelText('Value'), { target: { value: 'Green' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect((within(row(1)).getByLabelText('Value') as HTMLInputElement).value).toBe('Yellow')
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })

  it('keeps every control disabled while the studio is read-only', () => {
    renderEditor([{ label: 'Colour', value: 'Yellow' }], true)
    expect((within(row(1)).getByLabelText('Label') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Add line' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
