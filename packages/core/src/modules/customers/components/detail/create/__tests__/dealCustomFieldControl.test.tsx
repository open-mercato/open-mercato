/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { format } from 'date-fns/format'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { DealCustomFieldControl } from '../dealCustomFieldControl'

// A fixed instant the mocked DatePicker emits; expectations derive from the same value so the
// "yyyy-MM-dd" assertion stays timezone-independent.
const mockFixedDate = new Date('2026-05-24T12:00:00.000Z')

// Radix Select / DatePicker / TagInput / Checkbox depend on portals + pointer APIs jsdom lacks,
// so we stub them with thin controls that expose their change callbacks. Input/Textarea/Label stay
// real — the unit under test is DealCustomFieldControl's type routing + value coercion.
jest.mock('@open-mercato/ui/primitives/select', () => {
  const React = require('react')
  const Ctx = React.createContext({ onValueChange: (_value: string) => {} })
  return {
    Select: ({ onValueChange, children }: any) =>
      React.createElement(Ctx.Provider, { value: { onValueChange } }, children),
    SelectTrigger: ({ children }: any) => React.createElement('div', null, children),
    SelectTriggerLeading: ({ children }: any) => React.createElement('span', null, children),
    SelectValue: ({ placeholder, children }: any) =>
      React.createElement('span', null, children != null ? children : placeholder),
    SelectContent: ({ children }: any) => React.createElement('div', null, children),
    SelectItem: ({ value, children }: any) => {
      const ctx = React.useContext(Ctx)
      return React.createElement('button', { type: 'button', onClick: () => ctx.onValueChange(value) }, children)
    },
  }
})

jest.mock('@open-mercato/ui/primitives/checkbox', () => {
  const React = require('react')
  return {
    Checkbox: ({ checked, onCheckedChange }: any) =>
      React.createElement('input', {
        type: 'checkbox',
        checked: !!checked,
        onChange: (event: any) => onCheckedChange(event.target.checked),
      }),
  }
})

jest.mock('@open-mercato/ui/primitives/checkbox-field', () => {
  const React = require('react')
  return {
    CheckboxField: ({ label, checked, onCheckedChange, ...rest }: any) =>
      React.createElement('input', {
        type: 'checkbox',
        'aria-label': label,
        'aria-required': rest['aria-required'],
        'aria-invalid': rest['aria-invalid'],
        'aria-describedby': rest['aria-describedby'],
        checked: !!checked,
        onChange: (event: any) => onCheckedChange(event.target.checked),
      }),
  }
})

jest.mock('@open-mercato/ui/primitives/date-picker', () => {
  const React = require('react')
  return {
    DatePicker: ({ onChange }: any) =>
      React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          { type: 'button', 'data-testid': 'dp-set', onClick: () => onChange(mockFixedDate) },
          'set',
        ),
        React.createElement(
          'button',
          { type: 'button', 'data-testid': 'dp-clear', onClick: () => onChange(null) },
          'clear',
        ),
      ),
  }
})

jest.mock('@open-mercato/ui/primitives/tag-input', () => {
  const React = require('react')
  return {
    TagInput: ({ value, onChange }: any) =>
      React.createElement('input', {
        'data-testid': 'tag-input',
        defaultValue: (Array.isArray(value) ? value : []).join(','),
        onChange: (event: any) => onChange(event.target.value ? event.target.value.split(',') : []),
      }),
  }
})

function makeField(partial: Partial<CrudField> & { id: string; type: string }): CrudField {
  return { label: partial.id, ...partial } as unknown as CrudField
}

describe('DealCustomFieldControl', () => {
  it('renders a text field and emits the raw string', () => {
    const onChange = jest.fn()
    render(<DealCustomFieldControl field={makeField({ id: 'cf_name', type: 'text', label: 'Name' })} value="" onChange={onChange} />)
    expect(screen.getByText('Name')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Hello' } })
    expect(onChange).toHaveBeenCalledWith('Hello')
  })

  it('shows the required marker and error message', () => {
    render(
      <DealCustomFieldControl
        field={makeField({ id: 'cf_reason', type: 'text', label: 'Reason', required: true })}
        value=""
        onChange={() => {}}
        error="Required"
      />,
    )
    expect(screen.getByText('*')).toBeInTheDocument()
    expect(screen.getByText('Required')).toBeInTheDocument()
  })

  it('coerces a numeric field to a number, and clears to undefined', () => {
    const onChange = jest.fn()
    // Render with a non-empty controlled value so both changes (to '42' and to '') differ from the
    // displayed value and therefore fire onChange.
    render(<DealCustomFieldControl field={makeField({ id: 'cf_count', type: 'number', label: 'Count' })} value={5} onChange={onChange} />)
    const input = screen.getByRole('spinbutton')
    fireEvent.change(input, { target: { value: '42' } })
    expect(onChange).toHaveBeenLastCalledWith(42)
    fireEvent.change(input, { target: { value: '' } })
    expect(onChange).toHaveBeenLastCalledWith(undefined)
  })

  it('emits a boolean for a checkbox field', () => {
    const onChange = jest.fn()
    render(<DealCustomFieldControl field={makeField({ id: 'cf_active', type: 'checkbox', label: 'Active' })} value={false} onChange={onChange} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Active' }))
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('selects and clears a single-select field', () => {
    const onChange = jest.fn()
    render(
      <DealCustomFieldControl
        field={makeField({
          id: 'cf_priority',
          type: 'select',
          label: 'Priority',
          options: [
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High' },
          ],
        })}
        value="low"
        onChange={onChange}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'High' }))
    expect(onChange).toHaveBeenLastCalledWith('high')
    fireEvent.click(screen.getByRole('button', { name: '—' }))
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it('toggles a value into the array for a multi-select field', () => {
    const onChange = jest.fn()
    render(
      <DealCustomFieldControl
        field={makeField({
          id: 'cf_tags',
          type: 'select',
          label: 'Tags',
          multiple: true,
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        })}
        value={[]}
        onChange={onChange}
      />,
    )
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    expect(onChange).toHaveBeenCalledWith(['a'])
  })

  it('emits a string array for a tags field', () => {
    const onChange = jest.fn()
    render(<DealCustomFieldControl field={makeField({ id: 'cf_labels', type: 'tags', label: 'Labels' })} value={[]} onChange={onChange} />)
    fireEvent.change(screen.getByTestId('tag-input'), { target: { value: 'x,y' } })
    expect(onChange).toHaveBeenCalledWith(['x', 'y'])
  })

  it('formats a date field as yyyy-MM-dd and clears to undefined', () => {
    const onChange = jest.fn()
    render(<DealCustomFieldControl field={makeField({ id: 'cf_due', type: 'date', label: 'Due' })} value="" onChange={onChange} />)
    fireEvent.click(screen.getByTestId('dp-set'))
    expect(onChange).toHaveBeenLastCalledWith(format(mockFixedDate, 'yyyy-MM-dd'))
    fireEvent.click(screen.getByTestId('dp-clear'))
    expect(onChange).toHaveBeenLastCalledWith(undefined)
  })

  it('emits an ISO string for a datetime field', () => {
    const onChange = jest.fn()
    render(<DealCustomFieldControl field={makeField({ id: 'cf_at', type: 'datetime', label: 'At' })} value="" onChange={onChange} />)
    fireEvent.click(screen.getByTestId('dp-set'))
    expect(onChange).toHaveBeenLastCalledWith(mockFixedDate.toISOString())
  })

  it('delegates a custom-type field to its own registry component', () => {
    const onChange = jest.fn()
    const component = jest.fn((args: { value: unknown }) => (
      <div data-testid="custom-control">custom:{String(args.value)}</div>
    ))
    render(
      <DealCustomFieldControl
        field={makeField({ id: 'cf_widget', type: 'custom', label: 'Widget', component })}
        value="abc"
        onChange={onChange}
      />,
    )
    expect(screen.getByTestId('custom-control')).toHaveTextContent('custom:abc')
    expect(component).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cf_widget', value: 'abc', setValue: onChange, disabled: false }),
    )
  })

  it('does not duplicate a custom field error owned by the component', () => {
    const component = ({ error }: { error?: string }) => (
      <p data-testid="custom-error">{error}</p>
    )
    const { container } = render(
      <DealCustomFieldControl
        field={makeField({
          id: 'cf_phone',
          type: 'custom',
          label: 'Phone',
          component,
          rendersOwnError: true,
        })}
        value=""
        onChange={() => {}}
        error="Required"
      />,
    )

    expect(screen.getByTestId('custom-error')).toHaveTextContent('Required')
    expect(container.querySelector('.text-xs.text-status-error-text')).toBeNull()
  })

  describe('accessibility wiring (#12466)', () => {
    it('associates the label with a built-in control and exposes aria-required', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_reason', type: 'text', label: 'Reason', required: true })}
          value=""
          onChange={() => {}}
        />,
      )
      const input = screen.getByLabelText(/Reason/)
      expect(input).toBe(screen.getByRole('textbox'))
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input).not.toHaveAttribute('aria-invalid')
      expect(input).not.toHaveAttribute('aria-describedby')
    })

    it('does not set aria-required for optional built-in fields', () => {
      render(<DealCustomFieldControl field={makeField({ id: 'cf_note', type: 'text', label: 'Note' })} value="" onChange={() => {}} />)
      expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-required')
    })

    it('marks a built-in text control invalid and links it to the inline error element', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_reason', type: 'text', label: 'Reason', required: true })}
          value=""
          onChange={() => {}}
          error="This field is required"
        />,
      )
      const input = screen.getByRole('textbox')
      const error = screen.getByText('This field is required')
      expect(error.tagName).toBe('P')
      expect(error.id).toBeTruthy()
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input.getAttribute('aria-describedby')).toBe(error.id)
    })

    it.each(['number', 'textarea'] as const)('links %s controls to the inline error', (type) => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_x', type, label: 'X', required: true })}
          value=""
          onChange={() => {}}
          error="Bad value"
        />,
      )
      const control = type === 'number' ? screen.getByRole('spinbutton') : screen.getByRole('textbox')
      expect(control).toHaveAttribute('aria-required', 'true')
      expect(control).toHaveAttribute('aria-invalid', 'true')
      expect(control.getAttribute('aria-describedby')).toBe(screen.getByText('Bad value').id)
    })

    it('describes a built-in control with both the description and the error', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_reason', type: 'text', label: 'Reason', description: 'Why it matters' })}
          value=""
          onChange={() => {}}
          error="Nope"
        />,
      )
      const input = screen.getByRole('textbox')
      const tokens = (input.getAttribute('aria-describedby') ?? '').split(' ')
      expect(tokens).toEqual([screen.getByText('Why it matters').id, screen.getByText('Nope').id])
    })

    it('exposes aria-invalid and the error link for a checkbox field', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_ok', type: 'checkbox', label: 'Accept', required: true })}
          value={false}
          onChange={() => {}}
          error="Must accept"
        />,
      )
      const checkbox = screen.getByRole('checkbox', { name: 'Accept' })
      expect(checkbox).toHaveAttribute('aria-invalid', 'true')
      expect(checkbox.getAttribute('aria-describedby')).toBe(screen.getByText('Must accept').id)
    })

    it('applies required, invalid and describedby ARIA to the control rendered by a custom field component', () => {
      const component = ({ id, value, setValue }: { id: string; value: unknown; setValue: (v: unknown) => void }) => (
        <input id={id} value={typeof value === 'string' ? value : ''} onChange={(event) => setValue(event.target.value)} />
      )
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'displayName', type: 'custom', label: 'Display name', required: true, component })}
          value=""
          onChange={() => {}}
          error="Display name is required"
        />,
      )
      const input = screen.getByLabelText(/Display name/)
      expect(input.tagName).toBe('INPUT')
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input).toHaveAttribute('aria-invalid', 'true')
      const error = screen.getByText('Display name is required')
      expect(error.tagName).toBe('P')
      expect(input.getAttribute('aria-describedby')).toBe(error.id)
    })

    it('clears aria-invalid and aria-describedby on a custom field component once the error is gone', () => {
      const component = ({ id }: { id: string }) => <input id={id} />
      const field = makeField({ id: 'primaryEmail', type: 'custom', label: 'Primary email', component })
      const { rerender } = render(<DealCustomFieldControl field={field} value="" onChange={() => {}} error="Invalid email" />)
      const input = screen.getByLabelText(/Primary email/)
      expect(input).toHaveAttribute('aria-invalid', 'true')
      rerender(<DealCustomFieldControl field={field} value="" onChange={() => {}} />)
      expect(input).not.toHaveAttribute('aria-invalid')
      expect(input).not.toHaveAttribute('aria-describedby')
    })

    it('preserves control-owned aria-describedby tokens when an error is added to a custom field component', () => {
      const component = ({ id }: { id: string }) => <input id={id} aria-describedby="own-hint" />
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_c', type: 'custom', label: 'C', component })}
          value=""
          onChange={() => {}}
          error="Broken"
        />,
      )
      const tokens = (screen.getByRole('textbox').getAttribute('aria-describedby') ?? '').split(' ')
      expect(tokens).toContain('own-hint')
      expect(tokens).toContain(screen.getByText('Broken').id)
    })

    it('leaves invalid/describedby to a custom field that renders its own error but still sets aria-required', () => {
      const component = ({ id, error }: { id: string; error?: string }) => (
        <>
          <input id={id} aria-invalid={error ? true : undefined} aria-describedby={error ? 'own-error' : undefined} />
          <p id="own-error">{error}</p>
        </>
      )
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_own', type: 'custom', label: 'Own', required: true, rendersOwnError: true, component })}
          value=""
          onChange={() => {}}
          error="Own error"
        />,
      )
      const input = screen.getByRole('textbox')
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input.getAttribute('aria-describedby')).toBe('own-error')
      expect(screen.getAllByText('Own error')).toHaveLength(1)
    })
  })
})
