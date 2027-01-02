/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { FilterBar } from '../FilterBar'
import type { FilterDef, FilterOption, FilterValues } from '../FilterOverlay'

const OWNER_ID = '6f1c2a34-5b6d-4e7f-8a90-1b2c3d4e5f60'

function Host({ filters, initialValues = {} }: { filters: FilterDef[]; initialValues?: FilterValues }) {
  const [values, setValues] = React.useState<FilterValues>(initialValues)
  return (
    <I18nProvider locale="en" dict={{}}>
      <FilterBar filters={filters} values={values} onApply={setValues} />
    </I18nProvider>
  )
}

describe('FilterBar chip labels', () => {
  it.each(['combobox', 'tags'] as const)('uses the static options of a %s filter', (type) => {
    render(
      <Host
        filters={[{ id: 'owner', label: 'Owner', type, options: [{ value: OWNER_ID, label: 'Ada Lovelace' }] }]}
        initialValues={{ owner: type === 'tags' ? [OWNER_ID] : OWNER_ID }}
      />,
    )
    expect(screen.getByRole('button', { name: 'Owner: Ada Lovelace ×' })).toBeInTheDocument()
  })

  it('names the picked value after its option was loaded asynchronously, without loading it twice', async () => {
    const loadOptions = jest.fn(async (): Promise<FilterOption[]> => [{ value: OWNER_ID, label: 'Ada Lovelace' }])
    render(<Host filters={[{ id: 'owner', label: 'Owner', type: 'select', multiple: true, loadOptions }]} />)

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Ada Lovelace' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Apply' })[0])

    expect(screen.getByRole('button', { name: 'Owner: Ada Lovelace ×' })).toBeInTheDocument()
    expect(loadOptions).toHaveBeenCalledTimes(1)
  })

  it('keeps the label after a later search no longer returns the option', async () => {
    const loadOptions = jest.fn(async (query?: string): Promise<FilterOption[]> =>
      query === 'grace' ? [{ value: 'other', label: 'Grace Hopper' }] : [{ value: OWNER_ID, label: 'Ada Lovelace' }])
    render(
      <Host
        filters={[{ id: 'owner', label: 'Owner', type: 'combobox', loadOptions }]}
        initialValues={{ owner: OWNER_ID }}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Filters 1' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Owner: Ada Lovelace ×' })).toBeInTheDocument()
    })
    const input = screen.getByRole('combobox')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'grace' } })
    await waitFor(() => expect(loadOptions).toHaveBeenCalledWith('grace'))
    await act(async () => {})

    expect(screen.getByRole('button', { name: 'Owner: Ada Lovelace ×' })).toBeInTheDocument()
  })

  it('prefers formatValue and falls back to the raw value for an unknown option', () => {
    render(
      <Host
        filters={[
          { id: 'owner', label: 'Owner', type: 'combobox', options: [{ value: OWNER_ID, label: 'Ada Lovelace' }], formatValue: () => 'A. Lovelace' },
          { id: 'team', label: 'Team', type: 'combobox', options: [] },
        ]}
        initialValues={{ owner: OWNER_ID, team: 'team-1' }}
      />,
    )
    expect(screen.getByRole('button', { name: 'Owner: A. Lovelace ×' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Team: team-1 ×' })).toBeInTheDocument()
  })
})
