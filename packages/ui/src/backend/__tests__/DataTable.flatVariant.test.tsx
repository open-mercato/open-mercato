/** @jest-environment jsdom */
import * as React from 'react'
import { render } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '../DataTable'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

const columns = [{ accessorKey: 'title', header: 'Title' }]
const data = [{ id: '1', title: 'First record' }]

function renderTable(variant?: 'card' | 'flat') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <DataTable columns={columns} data={data} variant={variant} />
      </I18nProvider>
    </QueryClientProvider>,
  )
  const tableElement = result.container.querySelector('table')!
  const containerElement = tableElement.closest('.mx-1') as HTMLElement
  const headerClasses = result.container.querySelector('thead')!.className.split(/\s+/)
  return { ...result, containerElement, headerClasses, queryClient }
}

describe('DataTable variant', () => {
  it('renders the card frame by default', () => {
    const { containerElement, headerClasses, queryClient } = renderTable()
    try {
      expect(containerElement.className.split(/\s+/)).toEqual(expect.arrayContaining(['rounded-lg', 'border', 'bg-card']))
      expect(headerClasses).toContain('bg-card')
      expect(headerClasses).not.toContain('after:bg-border')
    } finally {
      queryClient.clear()
    }
  })

  it('renders on the page background without the card frame when flat', () => {
    const { containerElement, headerClasses, queryClient } = renderTable('flat')
    try {
      const containerClasses = containerElement.className.split(/\s+/)
      expect(containerClasses).not.toContain('rounded-lg')
      expect(containerClasses).not.toContain('border')
      expect(containerClasses).not.toContain('bg-card')
      expect(headerClasses).toEqual(expect.arrayContaining(['bg-background', 'after:bg-border']))
      expect(headerClasses).not.toContain('bg-card')
    } finally {
      queryClient.clear()
    }
  })
})
