/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '../DataTable'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

type Row = { id: string; name: string }

const columns = [{ accessorKey: 'name', header: 'Name' }]
const data: Row[] = [
  { id: 'a1', name: 'Alpha' },
  { id: 'b2', name: 'Beta' },
]

function renderTable(tourAnchor?: React.ComponentProps<typeof DataTable<Row>>['tourAnchor']) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <DataTable<Row> columns={columns} data={data} tourAnchor={tourAnchor} />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

function bodyRow(label: string): HTMLElement {
  return screen.getByText(label).closest('tr') as HTMLElement
}

describe('DataTable tourAnchor', () => {
  it('stamps data-tour and id params on every body row by default', () => {
    renderTable({ anchor: 'customers.people.row' })
    const alpha = bodyRow('Alpha')
    const beta = bodyRow('Beta')
    expect(alpha.getAttribute('data-tour')).toBe('customers.people.row')
    expect(alpha.getAttribute('data-tour-params')).toBe('{"id":"a1"}')
    expect(beta.getAttribute('data-tour-params')).toBe('{"id":"b2"}')
  })

  it('uses the custom params function when provided', () => {
    renderTable({ anchor: 'customers.people.row', params: (row) => ({ name: row.name }) })
    expect(bodyRow('Alpha').getAttribute('data-tour-params')).toBe('{"name":"Alpha"}')
  })

  it('adds no tour attributes when the prop is absent', () => {
    renderTable()
    const alpha = bodyRow('Alpha')
    expect(alpha.hasAttribute('data-tour')).toBe(false)
    expect(alpha.hasAttribute('data-tour-params')).toBe(false)
  })
})
