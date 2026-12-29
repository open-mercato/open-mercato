/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { FilterPills, type FilterPillField, type KeyedDeclaredFilter } from '../v2/FilterPills'

const dict = {
  'dashboard.v2.filters.add': 'Filter',
  'dashboard.v2.filters.is': 'is',
  'dashboard.v2.filters.isNot': 'is not',
  'dashboard.v2.filters.noValue': 'No value',
  'dashboard.v2.filters.noValues': 'No values',
  'dashboard.v2.filters.select': 'Select',
  'dashboard.v2.filters.remove': 'Remove filter',
  'dashboard.v2.filters.search': 'Search',
  'dashboard.v2.filters.condition': 'Condition',
}

function fields(): FilterPillField[] {
  return [
    { key: 'owner', label: 'Owner', kind: 'user', loadValues: jest.fn(async () => [{ value: 'u1', label: 'Anna' }, { value: 'u2', label: 'Piotr' }]) },
    { key: 'status', label: 'Deal status', kind: 'option', loadValues: jest.fn(async () => [{ value: 'open', label: 'Open' }]) },
  ]
}

describe('FilterPills', () => {
  it('shows an applied filter as field, condition and the labels of its values', async () => {
    const value: KeyedDeclaredFilter[] = [{ key: 'owner', operator: 'in', values: ['u1', 'u2'] }]
    renderWithProviders(<FilterPills fields={fields()} value={value} onChange={jest.fn()} max={5} />, { dict })

    expect(screen.getByText('Owner')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Condition: is' })).toBeInTheDocument()
    expect(await screen.findByText('Anna +1')).toBeInTheDocument()
  })

  it('loads labels only for fields that have a filter applied', async () => {
    const all = fields()
    renderWithProviders(<FilterPills fields={all} value={[{ key: 'owner', operator: 'in', values: ['u1'] }]} onChange={jest.fn()} max={5} />, { dict })

    await screen.findByText('Anna')
    expect(all[0].loadValues).toHaveBeenCalledTimes(1)
    expect(all[1].loadValues).not.toHaveBeenCalled()
  })

  it('lets the user replace a selection without exceeding the stored value limit', async () => {
    const choices = Array.from({ length: 51 }, (_, index) => ({ value: String(index), label: 'Item ' + index }))
    const field = { ...fields()[1], loadValues: async () => choices }
    const value: KeyedDeclaredFilter[] = [{ key: field.key, operator: 'in', values: choices.slice(0, 50).map((item) => item.value) }]
    renderWithProviders(<FilterPills fields={[field]} value={value} onChange={jest.fn()} max={5} />, { dict })
    fireEvent.click(await screen.findByText('Item 0 +49'))
    const extra = await screen.findByRole('checkbox', { name: 'Item 50' })
    expect(extra).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Item 0' }))
    expect(extra).toBeEnabled()
  })

  it('removes a filter', () => {
    const onChange = jest.fn()
    const value: KeyedDeclaredFilter[] = [
      { key: 'owner', operator: 'in', values: ['u1'] },
      { key: 'status', operator: 'in', values: ['open'] },
    ]
    renderWithProviders(<FilterPills fields={fields()} value={value} onChange={onChange} max={5} />, { dict })

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Owner' }))
    expect(onChange).toHaveBeenCalledWith([{ key: 'status', operator: 'in', values: ['open'] }])
  })

  it('turns a filter into an exclusion and keeps its values', async () => {
    const onChange = jest.fn()
    renderWithProviders(<FilterPills fields={fields()} value={[{ key: 'owner', operator: 'in', values: ['u1'] }]} onChange={onChange} max={5} />, { dict })

    fireEvent.click(screen.getByRole('button', { name: 'Condition: is' }))
    fireEvent.click(await screen.findByRole('button', { name: 'is not' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([{ key: 'owner', operator: 'not_in', values: ['u1'] }]))
  })

  it('offers only fields without a filter and none once the limit is reached', async () => {
    const value: KeyedDeclaredFilter[] = [{ key: 'owner', operator: 'in', values: ['u1'] }]
    const { rerender } = renderWithProviders(<FilterPills fields={fields()} value={value} onChange={jest.fn()} max={5} />, { dict })

    fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
    expect(await screen.findByRole('button', { name: 'Deal status' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Owner' })).not.toBeInTheDocument()

    rerender(<FilterPills fields={fields()} value={value} onChange={jest.fn()} max={1} />)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Filter' })).not.toBeInTheDocument())
  })

  it('adds a filter when a value is ticked and sends several ticks as one change', async () => {
    jest.useFakeTimers()
    try {
      const onChange = jest.fn()
      renderWithProviders(<FilterPills fields={fields()} value={[]} onChange={onChange} max={5} />, { dict })

      fireEvent.click(screen.getByRole('button', { name: 'Filter' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Owner' }))
      fireEvent.click(await screen.findByText('Anna'))
      fireEvent.click(await screen.findByText('Piotr'))
      expect(onChange).not.toHaveBeenCalled()

      jest.advanceTimersByTime(400)
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange).toHaveBeenCalledWith([{ key: 'owner', operator: 'in', values: ['u1', 'u2'] }])
    } finally {
      jest.useRealTimers()
    }
  })

  it('renders nothing when there is nothing to filter by', () => {
    const { container } = renderWithProviders(<FilterPills fields={[]} value={[]} onChange={jest.fn()} max={5} />, { dict })
    expect(container.querySelector('[data-slot=filter-pills]')).toBeNull()
  })
})
