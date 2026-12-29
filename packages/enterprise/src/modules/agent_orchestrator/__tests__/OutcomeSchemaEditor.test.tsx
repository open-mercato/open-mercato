/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { OutcomeSchemaEditor } from '../components/authoring/OutcomeSchemaEditor'
import { defaultResearchSchema } from '../components/authoring/types'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

function Editor({ onValidityChange = jest.fn() }: { onValidityChange?: (valid: boolean) => void }) {
  const [value, setValue] = React.useState(defaultResearchSchema)
  const [jsonText, setJsonText] = React.useState(() => JSON.stringify(value, null, 2))
  return (
    <OutcomeSchemaEditor
      value={value}
      jsonText={jsonText}
      resultKind="research"
      allowedActions={[]}
      onJsonTextChange={setJsonText}
      onVisualValidityChange={onValidityChange}
      onChange={(next, raw) => {
        setValue(next)
        setJsonText(raw ?? JSON.stringify(next, null, 2))
      }}
    />
  )
}

describe('OutcomeSchemaEditor', () => {
  it('keeps field inputs mounted and focused while clearing and typing a new name', () => {
    const onValidityChange = jest.fn()
    render(<Editor onValidityChange={onValidityChange} />)
    const name = screen.getByRole('textbox', { name: 'Field name' })
    name.focus()
    fireEvent.change(name, { target: { value: '' } })
    expect(screen.getByRole('textbox', { name: 'Field name' })).toBe(name)
    expect(document.activeElement).toBe(name)
    expect(onValidityChange).toHaveBeenLastCalledWith(false)
    for (const value of ['r', 're', 'result']) {
      fireEvent.change(name, { target: { value } })
      expect(screen.getByRole('textbox', { name: 'Field name' })).toBe(name)
      expect(document.activeElement).toBe(name)
    }
    expect(onValidityChange).toHaveBeenLastCalledWith(true)
    const description = screen.getByPlaceholderText('Description (optional)')
    description.focus()
    fireEvent.change(description, { target: { value: 'New description' } })
    expect(screen.getByPlaceholderText('Description (optional)')).toBe(description)
    expect(document.activeElement).toBe(description)
    fireEvent.click(screen.getByTestId('outcome-tab-json'))
    expect(JSON.parse((screen.getByTestId('outcome-json-textarea') as HTMLTextAreaElement).value)).toEqual({
      type: 'object',
      properties: { result: { type: 'string', description: 'New description' } },
      required: ['result'],
      additionalProperties: false,
    })
  })

  it('preserves visible invalid JSON and enters JSON-only mode for constrained schemas', () => {
    render(<Editor />)
    fireEvent.click(screen.getByTestId('outcome-tab-json'))
    const textarea = screen.getByTestId('outcome-json-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '{broken' } })
    expect(textarea.value).toBe('{broken')
    expect(screen.getByTestId('outcome-schema-errors')).toBeTruthy()
    const schema = {
      type: 'object', properties: { status: { type: 'string', const: 'approved' } },
      required: ['status'], additionalProperties: false,
    }
    fireEvent.change(textarea, { target: { value: JSON.stringify(schema) } })
    fireEvent.click(screen.getByTestId('outcome-tab-visual'))
    expect(screen.getByText('Advanced schema (JSON-only mode)')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Field name' })).toBeNull()
    fireEvent.click(screen.getByTestId('outcome-tab-json'))
    expect(JSON.parse((screen.getByTestId('outcome-json-textarea') as HTMLTextAreaElement).value)).toEqual(schema)
  })
})
