jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}))

import { render, screen, fireEvent } from '@testing-library/react'
import { ActiveFilterChips } from '../ActiveFilterChips'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { FilterFieldDef } from '@open-mercato/shared/lib/query/advanced-filter'

const fields: FilterFieldDef[] = [
  { key: 'status', label: 'Status', type: 'select', options: [{ value: 'active', label: 'Active', tone: 'success' }] },
  { key: 'owner', label: 'Owner', type: 'text' },
  { key: 'created_at', label: 'Created', type: 'date' },
  { key: 'tags', label: 'Tags', type: 'tags', options: [{ value: 't1', label: 'Hot' }, { value: 't2', label: 'Cold' }] },
]

function tree(...children: any[]): AdvancedFilterTree {
  return { root: { id: 'r', type: 'group', combinator: 'and', children } }
}

describe('ActiveFilterChips', () => {
  it('renders nothing when root has no children', () => {
    const { container } = render(<ActiveFilterChips tree={tree()} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('hides chips when popover is open', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'status', operator: 'is', value: 'active' })
    const { container } = render(<ActiveFilterChips tree={t} fields={fields} popoverOpen={true} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders one chip per top-level rule with field label and value', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'status', operator: 'is', value: 'active' })
    render(<ActiveFilterChips tree={t} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(screen.getByText(/Status/)).toBeInTheDocument()
    expect(screen.getByText(/Active/)).toBeInTheDocument()
  })

  it('renders multi-value rule with first value + N badge', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'tags', operator: 'has_any_of', value: ['t1', 't2'] })
    render(<ActiveFilterChips tree={t} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(screen.getByText(/Hot/)).toBeInTheDocument()
    expect(screen.getByText(/\+1/)).toBeInTheDocument()
  })

  it('collapses sub-group into one chip with first rule + remaining count', () => {
    const t = tree({
      id: 'g1',
      type: 'group',
      combinator: 'or',
      children: [
        { id: 'r1', type: 'rule', field: 'status', operator: 'is', value: 'active' },
        { id: 'r2', type: 'rule', field: 'status', operator: 'is', value: 'lead' },
        { id: 'r3', type: 'rule', field: 'status', operator: 'is', value: 'won' },
      ],
    })
    render(<ActiveFilterChips tree={t} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(screen.getByText(/\+2/)).toBeInTheDocument()
  })

  it('calls onRemoveNode with the rule id when × is clicked', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'status', operator: 'is', value: 'active' })
    const onRemoveNode = jest.fn()
    render(<ActiveFilterChips tree={t} fields={fields} popoverOpen={false} onRemoveNode={onRemoveNode} onOpen={() => {}} />)
    fireEvent.click(screen.getByLabelText(/remove/i))
    expect(onRemoveNode).toHaveBeenCalledWith('a')
  })

  it('truncates long values at 24 chars', () => {
    const longLabel = 'A'.repeat(40)
    const t = tree({ id: 'a', type: 'rule', field: 'owner', operator: 'is', value: longLabel })
    render(<ActiveFilterChips tree={t} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(screen.getByText(/A{1,24}…/)).toBeInTheDocument()
  })

  it('suppresses chips for reversed date between ranges and renders valid same-day and ascending ranges', () => {
    const reversed = tree({ id: 'rev', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-11'] })
    const { container, rerender } = render(
      <ActiveFilterChips tree={reversed} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />,
    )
    expect(container).toBeEmptyDOMElement()

    const sameDay = tree({ id: 'same', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-13'] })
    rerender(<ActiveFilterChips tree={sameDay} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(screen.getByText('Created: 2026-10-13 – 2026-10-13')).toBeInTheDocument()

    const ascending = tree({ id: 'asc', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-11', '2026-10-13'] })
    rerender(<ActiveFilterChips tree={ascending} fields={fields} popoverOpen={false} onRemoveNode={() => {}} onOpen={() => {}} />)
    expect(screen.getByText('Created: 2026-10-11 – 2026-10-13')).toBeInTheDocument()
  })
})
