/** @jest-environment jsdom */
import * as React from 'react'
import { DataTable } from '../DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { act, fireEvent, render, screen } from '@testing-library/react'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

jest.mock('../utils/apiCall', () => ({
  apiCall: async () => ({ ok: true, status: 200, result: undefined, response: { ok: true, status: 200 }, cacheStatus: null }),
  withScopedApiRequestHeaders: async (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
}))

jest.mock('../PerspectiveSidebar', () => ({
  PerspectiveSidebar: () => null,
}))

jest.mock('../injection/InjectionSpot', () => ({
  ...jest.requireActual<typeof import('../injection/InjectionSpot')>('../injection/InjectionSpot'),
  InjectionSpot: () => null,
}))

type Row = { id: string; code: string; region: string }

const columns: ColumnDef<Row>[] = [
  { accessorKey: 'code', header: 'Code' },
  { accessorKey: 'region', header: 'Region' },
]

const rows: Row[] = [{ id: '1', code: 'A-1', region: 'North' }]

function renderTable() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } })
  queryClient.setQueryData(['feature-check', 'perspectives'], { use: true, roleDefaults: false })
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <DataTable<Row> columns={columns} data={rows} perspective={{ tableId: 'resize-grip-test' }} />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

function firstGrip() {
  const handle = screen.getAllByRole('separator', { name: 'Resize column' })[0]
  const grip = handle.firstElementChild as HTMLElement
  return { handle, grip }
}

describe('DataTable column resize grip', () => {
  const originalPointerEvent = Object.getOwnPropertyDescriptor(window, 'PointerEvent')

  beforeAll(() => {
    if (typeof window.PointerEvent === 'undefined') {
      class PointerEventShim extends MouseEvent {}
      Object.defineProperty(window, 'PointerEvent', { value: PointerEventShim, configurable: true })
    }
  })

  afterAll(() => {
    if (originalPointerEvent) {
      Object.defineProperty(window, 'PointerEvent', originalPointerEvent)
    } else {
      delete (window as { PointerEvent?: unknown }).PointerEvent
    }
  })

  it('stays quiet at rest, darkens while dragging, and settles back on release', () => {
    renderTable()

    const { handle, grip } = firstGrip()
    expect(grip).toHaveClass('w-0', 'border-l-2', 'h-3.5', 'border-border', 'group-hover/resize:h-full')
    expect(grip).not.toHaveClass('border-muted-foreground')
    expect(grip.className).not.toMatch(/(^|\s)group-hover:/)
    expect(grip.className).not.toMatch(/group-hover\/resize:(bg|border)-/)

    fireEvent.pointerDown(handle, { button: 0, clientX: 100 })
    expect(firstGrip().grip).toHaveClass('h-full', 'border-muted-foreground')

    act(() => {
      fireEvent.pointerUp(document)
    })
    const settled = firstGrip().grip
    expect(settled).toHaveClass('h-3.5', 'border-border')
    expect(settled).not.toHaveClass('border-muted-foreground')
  })

  it('draws the line as a border on a non-transformed hit area so Chromium keeps it pixel-snapped', () => {
    renderTable()

    const { handle, grip } = firstGrip()
    expect(handle).toHaveClass('-right-1.5', 'w-3')
    expect(handle.className).not.toMatch(/(^|\s)-?translate-/)
    expect(grip.className).not.toMatch(/(^|\s)(w-0\.5|bg-)/)
  })
})
