/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../../i18n/en.json'
import { ConditionBuilder } from '../ConditionBuilder'
import type { GroupCondition } from '../utils/conditionValidation'

const dict = en as Record<string, string>

const GROUP: GroupCondition = {
  operator: 'AND',
  rules: [
    { field: 'status', operator: '=', value: 'ACTIVE' },
    { operator: 'OR', rules: [{ field: 'total', operator: '>=', value: 100 }] },
  ],
}

function renderBuilder(value: GroupCondition | null, onChange = jest.fn()) {
  renderWithProviders(<ConditionBuilder value={value} onChangeAction={onChange} showJsonPreview />, { dict })
  return onChange
}

describe('ConditionBuilder', () => {
  it('shows a plain-language summary of the current conditions', () => {
    renderBuilder(GROUP)
    expect(screen.getByTestId('business-rules-condition-summary')).toHaveTextContent(
      'Status is "ACTIVE" and total is at least 100',
    )
  })

  it('switches the root join with the all / any / not all control', () => {
    const onChange = renderBuilder(GROUP)
    fireEvent.click(screen.getAllByRole('radio', { name: 'any' })[0])
    expect(onChange).toHaveBeenCalledWith({ ...GROUP, operator: 'OR' })
  })

  it('applies valid JSON typed in JSON mode', () => {
    const onChange = renderBuilder(GROUP)
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'JSON' })
    expect((editor as HTMLTextAreaElement).value).toContain('"status"')

    const next: GroupCondition = { operator: 'OR', rules: [{ field: 'priority', operator: 'IN', value: ['high'] }] }
    fireEvent.change(editor, { target: { value: JSON.stringify(next) } })
    expect(onChange).toHaveBeenLastCalledWith(next)
  })

  it('keeps the last valid value and shows an error for broken JSON', () => {
    const onChange = renderBuilder(GROUP)
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'JSON' })

    fireEvent.change(editor, { target: { value: '{"operator": "AND", "rules": [' } })
    expect(screen.getByText('Invalid JSON.')).toBeInTheDocument()

    fireEvent.change(editor, { target: { value: '{"field": "status"}' } })
    expect(screen.getByText(/Not a valid condition group/)).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(editor, { target: { value: '{"operator": "AND", "rules": [null]}' } })
    expect(screen.getByText(/Not a valid condition group/)).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(editor, { target: { value: '{"operator": "BOGUS", "rules": []}' } })
    expect(screen.getByText(/Not a valid condition group/)).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(editor, { target: { value: '{"operator": "AND", "rules": [{"field": 123, "operator": "="}]}' } })
    expect(screen.getByText(/Not a valid condition group/)).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('clears the condition to null when JSON mode is emptied', () => {
    const onChange = renderBuilder(GROUP)
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }))
    const editor = screen.getByRole('textbox', { name: 'JSON' })

    fireEvent.change(editor, { target: { value: '   ' } })
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it('does not leak field-comparison mode onto the next row when deleting a row', () => {
    function StatefulHarness() {
      const [val, setVal] = React.useState<GroupCondition | null>({
        operator: 'AND',
        rules: [
          { field: 'shippedAt', operator: '>', value: null, valueField: 'promisedAt' },
          { field: 'status', operator: '=', value: 'ACTIVE' },
        ],
      })
      return <ConditionBuilder value={val} onChangeAction={setVal} />
    }
    renderWithProviders(<StatefulHarness />, { dict })

    const deleteButtons = screen.getAllByRole('button', { name: 'Delete condition' })
    fireEvent.click(deleteButtons[0])

    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveValue('ACTIVE')
  })

  it('parses boolean values cleanly in condition value input', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <ConditionBuilder
        value={{ operator: 'AND', rules: [{ field: 'isActive', operator: '=', value: null }] }}
        onChangeAction={onChange}
      />,
      { dict },
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Value' }), { target: { value: 'true' } })
    expect(onChange).toHaveBeenLastCalledWith({
      operator: 'AND',
      rules: [{ field: 'isActive', operator: '=', value: true, valueField: undefined }],
    })
  })

  it('renders list operators as tags and nested groups without a native nested button', () => {
    const { container } = renderWithProviders(
      <ConditionBuilder
        value={{ operator: 'AND', rules: [{ field: 'tier', operator: 'IN', value: ['gold', 'vip'] }] }}
        onChangeAction={jest.fn()}
      />,
      { dict },
    )
    expect(screen.getByText('gold')).toBeInTheDocument()
    expect(screen.getByText('vip')).toBeInTheDocument()
    expect(container.querySelector('button button')).toBeNull()
  })
})
