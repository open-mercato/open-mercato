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

const mockUseAvailableViewportHeight = jest.fn()

jest.mock('../utils/useAvailableViewportHeight', () => ({
  useAvailableViewportHeight: (...args: unknown[]) => mockUseAvailableViewportHeight(...args),
}))

const columns = [{ accessorKey: 'title', header: 'Title' }]
const data = [{ id: '1', title: 'First record' }]

function renderTable({ fillViewport, virtualized = false }: { fillViewport?: boolean; virtualized?: boolean } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const result = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <DataTable columns={columns} data={data} fillViewport={fillViewport} virtualized={virtualized} />
      </I18nProvider>
    </QueryClientProvider>,
  )
  const wrapper = result.container.querySelector('table')!.parentElement!
  return { ...result, wrapper, queryClient }
}

describe('DataTable fillViewport', () => {
  beforeEach(() => {
    mockUseAvailableViewportHeight.mockImplementation((_element: unknown, options?: { enabled?: boolean }) => (
      options?.enabled ? 500 : null
    ))
  })

  afterEach(() => {
    mockUseAvailableViewportHeight.mockReset()
  })

  it('sizes the scroll wrapper to the measured viewport height', () => {
    const { wrapper, queryClient, unmount } = renderTable({ fillViewport: true })
    try {
      expect(wrapper.style.height).toBe('500px')
      expect(wrapper.style.overflow).toBe('auto')
      expect(wrapper.style.maxHeight).toBe('')
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it('takes precedence over the virtualized max height', () => {
    const { wrapper, queryClient, unmount } = renderTable({ fillViewport: true, virtualized: true })
    try {
      expect(wrapper.style.height).toBe('500px')
      expect(wrapper.style.maxHeight).toBe('')
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it('keeps the default wrapper style when the prop is not set', () => {
    const { wrapper, queryClient, unmount } = renderTable()
    try {
      expect(wrapper.style.height).toBe('')
      expect(mockUseAvailableViewportHeight).toHaveBeenCalledWith(expect.anything(), { enabled: false })
    } finally {
      unmount()
      queryClient.clear()
    }
  })

  it('falls back to the virtualized max height when the viewport cannot be measured', () => {
    mockUseAvailableViewportHeight.mockReturnValue(null)
    const { wrapper, queryClient, unmount } = renderTable({ fillViewport: true, virtualized: true })
    try {
      expect(wrapper.style.height).toBe('')
      expect(wrapper.style.maxHeight).toBe('calc(100vh - 300px)')
    } finally {
      unmount()
      queryClient.clear()
    }
  })
})
