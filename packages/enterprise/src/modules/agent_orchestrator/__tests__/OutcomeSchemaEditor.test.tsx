/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { OutcomeSchemaEditor } from '../components/authoring/OutcomeSchemaEditor'
import { buildManagedProposalSchema, defaultResearchSchema, type VisualFieldRow } from '../components/authoring/types'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

function Editor({ onValidityChange = jest.fn() }: { onValidityChange?: (valid: boolean) => void }) {
  const [value, setValue] = React.useState(defaultResearchSchema)
  const [jsonText, setJsonText] = React.useState(() => JSON.stringify(value, null, 2))
  const [pendingVisualFields, setPendingVisualFields] = React.useState<VisualFieldRow[] | null>(null)
  return (
    <OutcomeSchemaEditor
      value={value}
      jsonText={jsonText}
      resultKind="research"
      allowedActions={[]}
      pendingVisualFields={pendingVisualFields}
      onPendingVisualFieldsChange={(next) => {
        setPendingVisualFields(next)
        onValidityChange(next === null)
      }}
      onJsonTextChange={setJsonText}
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

  it('marks proposal visual schema invalid instead of injecting a fallback note when the last field is removed', () => {
    const onValidityChange = jest.fn()
    function ProposalEditor() {
      const [value, setValue] = React.useState(() =>
        buildManagedProposalSchema(
          {
            type: 'object',
            properties: { reason: { type: 'string' } },
            required: ['reason'],
            additionalProperties: false,
          },
          ['customers.notes.create'],
        ),
      )
      const [jsonText, setJsonText] = React.useState(() => JSON.stringify(value, null, 2))
      const [pendingVisualFields, setPendingVisualFields] = React.useState<VisualFieldRow[] | null>(null)
      return (
        <OutcomeSchemaEditor
          value={value}
          jsonText={jsonText}
          resultKind="proposal"
          allowedActions={['customers.notes.create']}
          pendingVisualFields={pendingVisualFields}
          onPendingVisualFieldsChange={(next) => {
            setPendingVisualFields(next)
            onValidityChange(next === null)
          }}
          onJsonTextChange={setJsonText}
          onChange={(next, raw) => {
            setValue(next)
            setJsonText(raw ?? JSON.stringify(next, null, 2))
          }}
        />
      )
    }

    render(<ProposalEditor />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove field' }))
    expect(onValidityChange).toHaveBeenLastCalledWith(false)
    expect(screen.getByTestId('outcome-schema-errors')).toBeTruthy()
    fireEvent.click(screen.getByTestId('outcome-tab-json'))
    const parsed = JSON.parse((screen.getByTestId('outcome-json-textarea') as HTMLTextAreaElement).value)
    expect(parsed.properties.options.items.properties.actions.items.properties.payload.properties).toEqual({
      reason: { type: 'string' },
    })
  })

  it('generates non-colliding field names after removing an earlier visual field', () => {
    const onValidityChange = jest.fn()
    render(<Editor onValidityChange={onValidityChange} />)
    fireEvent.click(screen.getByTestId('visual-field-add'))
    const removeButtons = screen.getAllByRole('button', { name: 'Remove field' })
    fireEvent.click(removeButtons[0])
    fireEvent.click(screen.getByTestId('visual-field-add'))
    const names = screen.getAllByRole('textbox', { name: 'Field name' }).map((el) => (el as HTMLInputElement).value)
    expect(new Set(names).size).toBe(names.length)
    expect(onValidityChange).toHaveBeenLastCalledWith(true)
  })

  it('preserves invalid visual rows, edits and blocked validity across unmount/remount until corrected', () => {
    const onSaveAttempt = jest.fn()
    function SlotSwitchHarness() {
      const [slot, setSlot] = React.useState<'output' | 'other'>('output')
      const [value, setValue] = React.useState(defaultResearchSchema)
      const [jsonText, setJsonText] = React.useState(() => JSON.stringify(value, null, 2))
      const [pendingVisualFields, setPendingVisualFields] = React.useState<VisualFieldRow[] | null>(null)
      const visualFieldsValid = pendingVisualFields === null
      return (
        <div>
          <button type="button" onClick={() => setSlot(slot === 'output' ? 'other' : 'output')}>
            Toggle slot
          </button>
          <button
            type="button"
            onClick={() => {
              if (visualFieldsValid) onSaveAttempt(value)
            }}
          >
            Save
          </button>
          <span data-testid="validity-flag">{String(visualFieldsValid)}</span>
          {slot === 'output' ? (
            <OutcomeSchemaEditor
              value={value}
              jsonText={jsonText}
              resultKind="research"
              allowedActions={[]}
              pendingVisualFields={pendingVisualFields}
              onPendingVisualFieldsChange={setPendingVisualFields}
              onJsonTextChange={setJsonText}
              onChange={(next, raw) => {
                setValue(next)
                setJsonText(raw ?? JSON.stringify(next, null, 2))
              }}
            />
          ) : null}
        </div>
      )
    }

    render(<SlotSwitchHarness />)
    // Blank the field name, then edit its description & enum and add a second row while invalid
    fireEvent.change(screen.getByRole('textbox', { name: 'Field name' }), { target: { value: '' } })
    fireEvent.change(screen.getByPlaceholderText('Description (optional)'), { target: { value: 'Kept description' } })
    fireEvent.change(screen.getByPlaceholderText('Enum values (comma-separated)'), { target: { value: 'ok, warn' } })
    fireEvent.click(screen.getByTestId('visual-field-add'))
    expect(screen.getByTestId('validity-flag').textContent).toBe('false')
    expect(screen.getByTestId('outcome-schema-errors')).toBeTruthy()

    // Switch away (unmount OutcomeSchemaEditor): validity must remain false and save must remain blocked
    fireEvent.click(screen.getByRole('button', { name: 'Toggle slot' }))
    expect(screen.queryByTestId('outcome-schema-editor')).toBeNull()
    expect(screen.getByTestId('validity-flag').textContent).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSaveAttempt).not.toHaveBeenCalled()

    // Switch back (remount OutcomeSchemaEditor): invalid row, edits and error must all still be present
    fireEvent.click(screen.getByRole('button', { name: 'Toggle slot' }))
    const names = screen.getAllByRole('textbox', { name: 'Field name' }) as HTMLInputElement[]
    expect(names.map((el) => el.value)).toEqual(['', 'field_2'])
    expect((screen.getAllByPlaceholderText('Description (optional)')[0] as HTMLInputElement).value).toBe('Kept description')
    expect((screen.getAllByPlaceholderText('Enum values (comma-separated)')[0] as HTMLInputElement).value).toBe('ok, warn')
    expect(screen.getByTestId('outcome-schema-errors')).toBeTruthy()

    // Fix the blank name: validity turns true and all preserved edits emit into the schema
    fireEvent.change(names[0], { target: { value: 'status' } })
    expect(screen.getByTestId('validity-flag').textContent).toBe('true')
    expect(screen.queryByTestId('outcome-schema-errors')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSaveAttempt).toHaveBeenCalledWith({
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Kept description', enum: ['ok', 'warn'] },
        field_2: { type: 'string' },
      },
      required: ['status', 'field_2'],
      additionalProperties: false,
    })
  })

  it('preserves empty proposal payload fields across unmount/remount and resets when cleared externally', () => {
    function ProposalSlotHarness() {
      const [mounted, setMounted] = React.useState(true)
      const [value, setValue] = React.useState(() =>
        buildManagedProposalSchema(
          { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
          ['customers.notes.create'],
        ),
      )
      const [jsonText, setJsonText] = React.useState(() => JSON.stringify(value, null, 2))
      const [pendingVisualFields, setPendingVisualFields] = React.useState<VisualFieldRow[] | null>(null)
      return (
        <div>
          <button type="button" onClick={() => setMounted((m) => !m)}>Toggle</button>
          <button type="button" onClick={() => setPendingVisualFields(null)}>Clear pending</button>
          <span data-testid="validity-flag">{String(pendingVisualFields === null)}</span>
          {mounted ? (
            <OutcomeSchemaEditor
              value={value}
              jsonText={jsonText}
              resultKind="proposal"
              allowedActions={['customers.notes.create']}
              pendingVisualFields={pendingVisualFields}
              onPendingVisualFieldsChange={setPendingVisualFields}
              onJsonTextChange={setJsonText}
              onChange={(next, raw) => {
                setValue(next)
                setJsonText(raw ?? JSON.stringify(next, null, 2))
              }}
            />
          ) : null}
        </div>
      )
    }

    render(<ProposalSlotHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove field' }))
    expect(screen.getByTestId('validity-flag').textContent).toBe('false')
    expect(screen.queryAllByRole('textbox', { name: 'Field name' })).toHaveLength(0)

    // Unmount and remount: empty list and error persist
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
    expect(screen.getByTestId('validity-flag').textContent).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Toggle' }))
    expect(screen.queryAllByRole('textbox', { name: 'Field name' })).toHaveLength(0)
    expect(screen.getByTestId('outcome-schema-errors')).toBeTruthy()

    // External clear without schema change resets mounted builder back to the valid schema
    fireEvent.click(screen.getByRole('button', { name: 'Clear pending' }))
    expect(screen.getByTestId('validity-flag').textContent).toBe('true')
    expect((screen.getByRole('textbox', { name: 'Field name' }) as HTMLInputElement).value).toBe('reason')
    expect(screen.queryByTestId('outcome-schema-errors')).toBeNull()
  })

  it('reopens on the JSON tab with the error visible when the saved text is not valid JSON', () => {
    render(
      <OutcomeSchemaEditor
        value={defaultResearchSchema()}
        jsonText="{broken"
        resultKind="research"
        allowedActions={[]}
        pendingVisualFields={null}
        onPendingVisualFieldsChange={jest.fn()}
        onChange={jest.fn()}
        onJsonTextChange={jest.fn()}
      />,
    )
    expect((screen.getByTestId('outcome-json-textarea') as HTMLTextAreaElement).value).toBe('{broken')
    expect(screen.getByTestId('outcome-schema-errors').textContent).toContain('Invalid JSON')
  })
})
