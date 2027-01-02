jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}))

import { render, screen, fireEvent, within } from '@testing-library/react'
import { AdvancedFilterBuilder } from '../AdvancedFilterBuilder'
import { createEmptyTree, makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'

const fields = [
  { key: 'name', label: 'Name', type: 'text' as const, group: 'CRM' },
  {
    key: 'status',
    label: 'Status',
    type: 'select' as const,
    group: 'CRM',
    options: [{ value: 'a', label: 'Active', tone: 'success' as const }],
  },
]

describe('AdvancedFilterBuilder — rewrite', () => {
  it('renders nothing inside the body when tree has no rules', () => {
    const tree = createEmptyTree()
    render(
      <AdvancedFilterBuilder
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
      />,
    )
    // Empty tree → no group toolbar, no row labels, no connector words.
    expect(screen.queryByTestId('advanced-filter-combinator-toggle')).not.toBeInTheDocument()
    expect(screen.queryByText(/^where:?$/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^and$/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^or$/i)).not.toBeInTheDocument()
  })

  it('renders the Kendo-style And/Or toggle once the root group has rules — no Where prefix, no row connector words', () => {
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          {
            id: 'a',
            type: 'rule' as const,
            field: 'name',
            operator: 'contains' as const,
            value: 'X',
          } as any,
          {
            id: 'b',
            type: 'rule' as const,
            field: 'name',
            operator: 'contains' as const,
            value: 'Y',
          } as any,
        ],
      },
    }
    render(
      <AdvancedFilterBuilder
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
      />,
    )
    const toggle = screen.getByTestId('advanced-filter-combinator-toggle')
    expect(toggle).toBeInTheDocument()
    expect(toggle).toHaveAttribute('data-combinator', 'and')
    // Toggle exposes both choices as buttons with aria-pressed reflecting selection.
    const andBtn = screen.getByRole('button', { name: /^And$/, pressed: true })
    const orBtn = screen.getByRole('button', { name: /^Or$/, pressed: false })
    expect(andBtn).toBeInTheDocument()
    expect(orBtn).toBeInTheDocument()
    // No "Where" prefix and no inline `and` / `or` row words anywhere.
    expect(screen.queryByText(/^where:?$/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/^and$/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^or$/)).not.toBeInTheDocument()
  })

  it('clicking the unselected side of the toggle dispatches updateGroupCombinator', () => {
    const onChange = jest.fn()
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          {
            id: 'a',
            type: 'rule' as const,
            field: 'name',
            operator: 'contains' as const,
            value: 'X',
          } as any,
        ],
      },
    }
    render(
      <AdvancedFilterBuilder
        fields={fields}
        value={tree}
        onChange={onChange}
        onApply={() => {}}
        onClear={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /^Or$/, pressed: false }))
    expect(onChange).toHaveBeenCalledTimes(1)
    const next = onChange.mock.calls[0][0]
    expect(next.root.combinator).toBe('or')
  })

  it('renders a nested toolbar for a sub-group with combinator=or', () => {
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          {
            id: 'g',
            type: 'group' as const,
            combinator: 'or' as const,
            children: [
              {
                id: 'a',
                type: 'rule' as const,
                field: 'name',
                operator: 'contains' as const,
                value: 'X',
              } as any,
            ],
          } as any,
        ],
      },
    }
    render(
      <AdvancedFilterBuilder
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
      />,
    )
    const toggles = screen.getAllByTestId('advanced-filter-combinator-toggle')
    expect(toggles).toHaveLength(2)
    expect(toggles.map((el) => el.getAttribute('data-combinator')).sort()).toEqual(['and', 'or'])
  })

  it('Cmd+Enter calls onApply', () => {
    const onApply = jest.fn()
    const tree = createEmptyTree()
    render(
      <AdvancedFilterBuilder
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={onApply}
        onClear={() => {}}
      />,
    )
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true })
    expect(onApply).toHaveBeenCalled()
  })

  it('renders red ring + translated error message when pendingErrors include the rule', () => {
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          {
            id: 'a',
            type: 'rule' as const,
            field: 'name',
            operator: 'contains' as const,
            value: '',
          } as any,
        ],
      },
    }
    const errors = [
      {
        ruleId: 'a',
        messageKey: 'ui.advancedFilter.error.missingValue',
        message: 'Pick a value',
      },
    ]
    const { container } = render(
      <AdvancedFilterBuilder
        fields={fields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={errors}
      />,
    )
    expect(container.querySelector('.border-status-error-border')).not.toBeNull()
    expect(container.textContent).toContain('Pick a value')
  })

  it('marks reversed date between inputs invalid and links them to the inline error message', () => {
    const dateFields = [
      { key: 'created_at', label: 'Created', type: 'date' as const, group: 'Dates' },
    ]
    const tree = {
      root: {
        id: 'r',
        type: 'group' as const,
        combinator: 'and' as const,
        children: [
          {
            id: 'date-rule',
            type: 'rule' as const,
            field: 'created_at',
            operator: 'between' as const,
            value: ['2026-10-13', '2026-10-11'],
          },
        ],
      },
    }
    const errors = [
      {
        ruleId: 'date-rule',
        messageKey: 'ui.advancedFilter.error.betweenReversed',
        message: 'End date must be on or after start date',
      },
    ]
    render(
      <AdvancedFilterBuilder
        fields={dateFields}
        value={tree}
        onChange={() => {}}
        onApply={() => {}}
        onClear={() => {}}
        pendingErrors={errors}
      />,
    )
    const errorEl = screen.getByTestId('filter-rule-error')
    expect(errorEl).toHaveTextContent('End date must be on or after start date')
    const startInput = screen.getByLabelText('Start')
    const endInput = screen.getByLabelText('End')
    expect(startInput).toHaveAttribute('aria-invalid', 'true')
    expect(endInput).toHaveAttribute('aria-invalid', 'true')
    expect(startInput).toHaveAttribute('aria-describedby', errorEl.id)
    expect(endInput).toHaveAttribute('aria-describedby', errorEl.id)
  })
})

describe('AdvancedFilterBuilder — tags fields (#7459)', () => {
  const tagFields = [
    { key: 'tags', label: 'Tags', type: 'tags' as const, options: [{ value: 'vip', label: 'VIP' }] },
  ]
  const tagTree = (operator: 'has_any_of' | 'has_all_of' | 'has_none_of' | 'is_empty', value: unknown) => ({
    root: {
      id: 'r',
      type: 'group' as const,
      combinator: 'and' as const,
      children: [{ id: 'a', type: 'rule' as const, field: 'tags', operator, value }],
    },
  })

  it.each(['has_any_of', 'has_all_of', 'has_none_of'] as const)('renders a multi-value tags input for %s instead of a text input', (operator) => {
    render(
      <AdvancedFilterBuilder fields={tagFields} value={tagTree(operator, ['vip'])} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    const wrapper = screen.getByTestId('tags-value-input')
    expect(wrapper).toBeInTheDocument()
    expect(wrapper.textContent).toContain('VIP')
    expect(screen.queryByLabelText('Text value')).not.toBeInTheDocument()
  })

  it('appends a typed value to the rule as an array', () => {
    const onChange = jest.fn()
    render(
      <AdvancedFilterBuilder fields={tagFields} value={tagTree('has_all_of', ['vip'])} onChange={onChange} onApply={() => {}} onClear={() => {}} />,
    )
    const input = screen.getByTestId('tags-value-input').querySelector('input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'eu' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const nextTree = onChange.mock.calls[onChange.mock.calls.length - 1][0]
    expect(nextTree.root.children[0].value).toEqual(['vip', 'eu'])
  })

  it('treats a legacy string value as an empty selection', () => {
    render(
      <AdvancedFilterBuilder fields={tagFields} value={tagTree('has_any_of', '')} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    const wrapper = screen.getByTestId('tags-value-input')
    expect(within(wrapper).queryByRole('button', { name: /^Remove/ })).not.toBeInTheDocument()
  })

  it('renders no value input for the valueless is_empty operator', () => {
    render(
      <AdvancedFilterBuilder fields={tagFields} value={tagTree('is_empty', undefined)} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    expect(screen.queryByTestId('tags-value-input')).not.toBeInTheDocument()
  })
})

describe('AdvancedFilterBuilder — multi-value picker', () => {
  it('renders options without nesting a button inside the option button', () => {
    const tree = makeRuleTree({ field: 'status', operator: 'is_any_of', value: ['a'] })
    render(
      <AdvancedFilterBuilder fields={fields} value={tree} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    fireEvent.click(screen.getByTestId('multi-value-trigger'))
    const option = screen.getByRole('option', { name: /Active/ })
    expect(option).toHaveAttribute('aria-selected', 'true')
    expect(option.querySelector('button')).toBeNull()
    expect(option.querySelector('[data-state="checked"]')).not.toBeNull()
  })
})

describe('AdvancedFilterBuilder — remote select options', () => {
  it('lists options from loadOptions for select fields without static options', async () => {
    const loadOptions = jest.fn().mockResolvedValue([
      { value: 'north', label: 'North' },
      { value: 'south', label: 'South' },
    ])
    const remoteFields = [{ key: 'cf_regions', label: 'Regions', type: 'select' as const, loadOptions }]
    const tree = makeRuleTree({ field: 'cf_regions', operator: 'is_any_of', value: [] })
    render(
      <AdvancedFilterBuilder fields={remoteFields} value={tree} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    expect(loadOptions).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('multi-value-trigger'))
    expect(await screen.findByRole('option', { name: /North/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /South/ })).toBeInTheDocument()
  })

  it('merges loaded options after static options without duplicates', async () => {
    const loadOptions = jest.fn().mockResolvedValue([
      { value: 'a', label: 'Active (remote)' },
      { value: 'b', label: 'Blocked' },
    ])
    const mergedFields = [{ ...fields[1], loadOptions }]
    const tree = makeRuleTree({ field: 'status', operator: 'is_any_of', value: [] })
    render(
      <AdvancedFilterBuilder fields={mergedFields} value={tree} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    fireEvent.click(screen.getByTestId('multi-value-trigger'))
    expect(await screen.findByRole('option', { name: /Blocked/ })).toBeInTheDocument()
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Active', 'Blocked'])
  })

  it('does not call loadOptions for non-select fields', () => {
    const loadOptions = jest.fn().mockResolvedValue([])
    const textFields = [{ key: 'name', label: 'Name', type: 'text' as const, loadOptions }]
    const tree = makeRuleTree({ field: 'name', operator: 'contains', value: '' })
    render(
      <AdvancedFilterBuilder fields={textFields} value={tree} onChange={() => {}} onApply={() => {}} onClear={() => {}} />,
    )
    expect(loadOptions).not.toHaveBeenCalled()
  })
})
