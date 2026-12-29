/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
    Select: ({ onValueChange, required, children }: any) =>
      React.createElement(
        Ctx.Provider,
        { value: { onValueChange } },
        React.createElement('div', { 'data-testid': 'select-root', 'data-required': required ? 'true' : undefined }, children),
      ),
    SelectTrigger: ({ children, id, ...rest }: any) =>
      React.createElement(
        'button',
        {
          type: 'button',
          role: 'combobox',
          id,
          'aria-required': rest['aria-required'],
          'aria-invalid': rest['aria-invalid'],
          'aria-describedby': rest['aria-describedby'],
        },
        children,
      ),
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
    CheckboxField: ({ label, checked, onCheckedChange, required, ...rest }: any) =>
      React.createElement('input', {
        type: 'checkbox',
        'aria-label': label,
        required: !!required,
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
    DatePicker: ({ id, onChange, required, ...rest }: any) =>
      React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            id,
            'data-slot': 'date-picker-trigger',
            'data-testid': 'dp-trigger',
            'aria-required': required ? 'true' : undefined,
            'aria-describedby': rest['aria-describedby'],
          },
          'trigger',
        ),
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
    TagInput: ({ id, value, onChange, ...rest }: any) =>
      React.createElement('input', {
        id,
        'data-testid': 'tag-input',
        'aria-invalid': rest['aria-invalid'],
        'aria-describedby': 'tag-internal-hint',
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

  describe('accessibility attributes (#12466)', () => {
    it('wires label and aria-required on required text fields without native required blocking form validation', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_reason', type: 'text', label: 'Reason', required: true })}
          value=""
          onChange={() => {}}
        />,
      )
      const input = screen.getByLabelText(/Reason/)
      expect(input).toBe(screen.getByRole('textbox'))
      expect(input).not.toHaveAttribute('required')
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input).not.toHaveAttribute('aria-invalid')
      expect(input).not.toHaveAttribute('aria-describedby')
    })

    it('omits required and aria-required on optional text fields', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_note', type: 'text', label: 'Note' })}
          value=""
          onChange={() => {}}
        />,
      )
      const input = screen.getByRole('textbox')
      expect(input).not.toHaveAttribute('required')
      expect(input).not.toHaveAttribute('aria-required')
    })

    it('links invalid text controls to the rendered error element and clears attributes when resolved', () => {
      const field = makeField({ id: 'cf_reason', type: 'text', label: 'Reason', required: true })
      const { rerender } = render(
        <DealCustomFieldControl field={field} value="" onChange={() => {}} error="This field is required" />,
      )
      const input = screen.getByRole('textbox')
      const errorEl = screen.getByText('This field is required')
      expect(errorEl.tagName).toBe('P')
      expect(errorEl.id).toBeTruthy()
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input).toHaveAttribute('aria-describedby', errorEl.id)

      rerender(<DealCustomFieldControl field={field} value="ok" onChange={() => {}} />)
      expect(input).not.toHaveAttribute('aria-invalid')
      expect(input).not.toHaveAttribute('aria-describedby')
    })

    it.each(['number', 'richtext', 'textarea'] as const)('wires aria-required, aria-invalid, and aria-describedby on %s fields', (type) => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: `cf_${type}`, type, label: 'Field', required: true })}
          value=""
          onChange={() => {}}
          error="Bad value"
        />,
      )
      const control = type === 'number' ? screen.getByRole('spinbutton') : screen.getByRole('textbox')
      const errorEl = screen.getByText('Bad value')
      expect(control).not.toHaveAttribute('required')
      expect(control).toHaveAttribute('aria-required', 'true')
      expect(control).toHaveAttribute('aria-invalid', 'true')
      expect(control).toHaveAttribute('aria-describedby', errorEl.id)
    })

    it('includes both description and error ids in aria-describedby for built-in controls', () => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_reason', type: 'text', label: 'Reason', description: 'Helpful note' })}
          value=""
          onChange={() => {}}
          error="Invalid value"
        />,
      )
      const input = screen.getByRole('textbox')
      const descriptionEl = screen.getByText('Helpful note')
      const errorEl = screen.getByText('Invalid value')
      expect(descriptionEl.id).toBeTruthy()
      expect(errorEl.id).toBeTruthy()
      expect(input.getAttribute('aria-describedby')?.split(' ')).toEqual([descriptionEl.id, errorEl.id])
    })

    it('wires aria-required, aria-invalid, and error link on checkbox fields without dangling description id', () => {
      const { rerender } = render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_ok', type: 'checkbox', label: 'Accept', description: 'Terms apply', required: true })}
          value={false}
          onChange={() => {}}
        />,
      )
      const checkbox = screen.getByRole('checkbox', { name: 'Accept' })
      expect(checkbox).not.toHaveAttribute('required')
      expect(checkbox).toHaveAttribute('aria-required', 'true')
      expect(checkbox).not.toHaveAttribute('aria-invalid')
      expect(checkbox).not.toHaveAttribute('aria-describedby')

      rerender(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_ok', type: 'checkbox', label: 'Accept', description: 'Terms apply', required: true })}
          value={false}
          onChange={() => {}}
          error="Must accept"
        />,
      )
      const errorEl = screen.getByText('Must accept')
      expect(checkbox).toHaveAttribute('aria-invalid', 'true')
      expect(checkbox).toHaveAttribute('aria-describedby', errorEl.id)
    })

    it('wires aria-required, aria-invalid, and aria-describedby on single-select fields', () => {
      render(
        <DealCustomFieldControl
          field={makeField({
            id: 'cf_priority',
            type: 'select',
            label: 'Priority',
            required: true,
            options: [{ value: 'high', label: 'High' }],
          })}
          value=""
          onChange={() => {}}
          error="Pick a priority"
        />,
      )
      expect(screen.getByTestId('select-root')).not.toHaveAttribute('data-required')
      const trigger = screen.getByRole('combobox')
      const label = screen.getByText('Priority').closest('label')
      const errorEl = screen.getByText('Pick a priority')
      expect(label).toHaveAttribute('for', trigger.id)
      expect(trigger).toHaveAttribute('aria-required', 'true')
      expect(trigger).toHaveAttribute('aria-invalid', 'true')
      expect(trigger).toHaveAttribute('aria-describedby', errorEl.id)
    })

    it('wires group label and aria-describedby on multi-select fields without invalid role props', () => {
      render(
        <DealCustomFieldControl
          field={makeField({
            id: 'cf_multi',
            type: 'select',
            label: 'Categories',
            multiple: true,
            required: true,
            options: [
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
            ],
          })}
          value={[]}
          onChange={() => {}}
          error="Select at least one"
        />,
      )
      const group = screen.getByRole('group')
      const label = screen.getByText('Categories').closest('label')
      const errorEl = screen.getByText('Select at least one')
      expect(label?.id).toBeTruthy()
      expect(label).not.toHaveAttribute('for')
      expect(group).toHaveAttribute('aria-labelledby', label?.id)
      expect(group).not.toHaveAttribute('aria-required')
      expect(group).not.toHaveAttribute('aria-invalid')
      expect(group).toHaveAttribute('aria-describedby', errorEl.id)
    })

    it.each(['date', 'datetime'] as const)('exposes localized required text in aria-describedby without placing aria-required on %s button triggers', (type) => {
      render(
        <DealCustomFieldControl
          field={makeField({ id: `cf_${type}`, type, label: 'When', required: true })}
          value=""
          onChange={() => {}}
          error="Date required"
        />,
      )
      const trigger = screen.getByTestId('dp-trigger')
      const requiredEl = screen.getByText('Required')
      const errorEl = screen.getByText('Date required')
      expect(trigger).not.toHaveAttribute('aria-required')
      expect(trigger).toHaveAttribute('aria-invalid', 'true')
      expect(requiredEl).toHaveClass('sr-only')
      expect(trigger.getAttribute('aria-describedby')?.split(' ')).toEqual([requiredEl.id, errorEl.id])
    })

    it('syncs accessibility attributes onto a late-mounted custom control once its input mounts', async () => {
      let mountInput: (() => void) | null = null
      function LateMountedInput({ id, value, setValue }: { id: string; value: unknown; setValue: (v: unknown) => void }) {
        const [ready, setReady] = React.useState(false)
        mountInput = () => setReady(true)
        if (!ready) {
          return <span data-testid="late-loading">Loading…</span>
        }
        return (
          <input
            id={id}
            data-testid="late-input"
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
          />
        )
      }

      render(
        <DealCustomFieldControl
          field={makeField({
            id: 'cf_late',
            type: 'custom',
            label: 'Late field',
            required: true,
            description: 'Appears after loading',
            component: (props) => <LateMountedInput {...props} />,
          })}
          value=""
          onChange={() => {}}
          error="Late value required"
        />,
      )

      expect(screen.getByTestId('late-loading')).toBeInTheDocument()
      act(() => {
        mountInput?.()
      })

      const input = await screen.findByTestId('late-input')
      const descriptionEl = screen.getByText('Appears after loading')
      const errorEl = screen.getByText('Late value required')
      await waitFor(() => {
        expect(input).toHaveAttribute('aria-required', 'true')
        expect(input).toHaveAttribute('aria-invalid', 'true')
        expect(input.getAttribute('aria-describedby')?.split(' ')).toEqual([descriptionEl.id, errorEl.id])
      })
    })

    it('targets the control owning field.id even when another combobox precedes it and cleans up fallback controls', async () => {
      let mountPrimary: (() => void) | null = null
      function CompositeLateControl({ id }: { id: string }) {
        const [showPrimary, setShowPrimary] = React.useState(false)
        mountPrimary = () => setShowPrimary(true)
        return (
          <div>
            <button
              type="button"
              role="combobox"
              aria-label="Prefix selector"
              aria-controls="prefix-list"
              aria-expanded={false}
            >
              US
            </button>
            {showPrimary ? <input id={id} type="tel" data-testid="primary-tel" /> : null}
          </div>
        )
      }

      render(
        <DealCustomFieldControl
          field={makeField({
            id: 'cf_composite',
            type: 'custom',
            label: 'Composite phone',
            required: true,
            component: (props) => <CompositeLateControl id={props.id} />,
          })}
          value=""
          onChange={() => {}}
          error="Phone required"
        />,
      )

      const prefix = screen.getByRole('combobox', { name: 'Prefix selector' })
      expect(prefix).toHaveAttribute('aria-required', 'true')

      act(() => {
        mountPrimary?.()
      })

      const tel = await screen.findByTestId('primary-tel')
      const errorEl = screen.getByText('Phone required')
      await waitFor(() => {
        expect(prefix).not.toHaveAttribute('aria-required')
        expect(prefix).not.toHaveAttribute('aria-invalid')
        expect(prefix).not.toHaveAttribute('aria-describedby')
        expect(tel).toHaveAttribute('aria-required', 'true')
        expect(tel).toHaveAttribute('aria-invalid', 'true')
        expect(tel).toHaveAttribute('aria-describedby', errorEl.id)
      })
    })

    it('syncs aria-required, aria-invalid, and merges aria-describedby onto tags input', () => {
      const field = makeField({ id: 'cf_tags', type: 'tags', label: 'Tags', required: true, description: 'Comma separated' })
      const { rerender } = render(
        <DealCustomFieldControl field={field} value={[]} onChange={() => {}} error="At least one tag" />,
      )
      const input = screen.getByTestId('tag-input')
      const descriptionEl = screen.getByText('Comma separated')
      const errorEl = screen.getByText('At least one tag')
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input.getAttribute('aria-describedby')?.split(' ')).toEqual([
        'tag-internal-hint',
        descriptionEl.id,
        errorEl.id,
      ])

      rerender(<DealCustomFieldControl field={field} value={['ok']} onChange={() => {}} />)
      expect(input).not.toHaveAttribute('aria-invalid')
      expect(input.getAttribute('aria-describedby')?.split(' ')).toEqual([
        'tag-internal-hint',
        descriptionEl.id,
      ])
    })

    it('links custom field controls and merges aria-describedby while keeping id backward-compatible', () => {
      const component = ({ id, value, setValue }: { id: string; value: unknown; setValue: (v: unknown) => void }) => (
        <input
          id={id}
          aria-describedby="custom-hint"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => setValue(event.target.value)}
        />
      )
      render(
        <DealCustomFieldControl
          field={makeField({ id: 'cf_custom', type: 'custom', label: 'Custom Display', required: true, component })}
          value=""
          onChange={() => {}}
          error="Required"
        />,
      )
      const input = screen.getByLabelText(/Custom Display/)
      const errorEl = screen.getByText('Required')
      expect(input.id).toBe('cf_custom')
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input.getAttribute('aria-describedby')?.split(' ')).toEqual(['custom-hint', errorEl.id])
    })

    it('preserves custom component error ownership when rendersOwnError is true', () => {
      const component = ({ id, error }: { id: string; error?: string }) => (
        <div>
          <input id={id} aria-describedby="own-err" aria-invalid={error ? true : undefined} />
          {error ? <p id="own-err">{error}</p> : null}
        </div>
      )
      const { container } = render(
        <DealCustomFieldControl
          field={makeField({
            id: 'cf_owned',
            type: 'custom',
            label: 'Owned',
            required: true,
            component,
            rendersOwnError: true,
          })}
          value=""
          onChange={() => {}}
          error="Owned error"
        />,
      )
      const input = screen.getByLabelText(/Owned/)
      expect(input).toHaveAttribute('aria-required', 'true')
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(input).toHaveAttribute('aria-describedby', 'own-err')
      expect(container.querySelector('.text-xs.text-status-error-text')).toBeNull()
    })
  })
})
