import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DateRangePicker } from '../v2/DateRangePicker'

const dict = {
  'dashboard.v2.dateRange.apply': 'Apply',
  'dashboard.v2.dateRange.cancel': 'Cancel',
  'dashboard.v2.dateRange.invalidCustomRange': 'Choose a date range of 1 to 366 days.',
}

function mockViewport(isMobile: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: isMobile,
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }),
  })
}

beforeEach(() => {
  mockViewport(false)
})

afterEach(() => {
  Reflect.deleteProperty(window, 'matchMedia')
})

function openPicker() {
  fireEvent.click(screen.getByRole('button', { expanded: false }))
  return screen.getByRole('button', { name: 'Apply' })
}

it('explains an oversized custom range and never applies it, not even with Ctrl+Enter', () => {
  const onChange = jest.fn()
  renderWithProviders(
    <DateRangePicker value={{ preset: 'custom', from: '2024-01-01', to: '2025-01-01', compare: 'none' }} onChange={onChange} />,
    { dict },
  )

  const apply = openPicker()

  expect(apply).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('366 days')
  fireEvent.keyDown(apply, { key: 'Enter', ctrlKey: true })
  expect(onChange).not.toHaveBeenCalled()
})

it('applies a custom range of a full leap year', () => {
  const onChange = jest.fn()
  renderWithProviders(
    <DateRangePicker value={{ preset: 'custom', from: '2024-01-01', to: '2024-12-31', compare: 'none' }} onChange={onChange} />,
    { dict },
  )

  const apply = openPicker()

  expect(apply).toBeEnabled()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  fireEvent.click(apply)
  expect(onChange).toHaveBeenCalledWith({ preset: 'custom', from: '2024-01-01', to: '2024-12-31', compare: 'none' })
})

describe('calendar layout', () => {
  const value = { preset: 'custom' as const, from: '2026-11-19', to: '2026-12-18', compare: 'none' as const }

  it('shows one month ending on the range end on a phone, without days of neighbouring months', () => {
    mockViewport(true)
    renderWithProviders(<DateRangePicker value={value} onChange={jest.fn()} />, { dict })

    openPicker()

    const grids = screen.getAllByRole('grid')
    expect(grids).toHaveLength(1)
    expect(grids[0]).toHaveAccessibleName(/December 2026/)
    expect(document.querySelectorAll('[data-outside]:not([data-hidden])')).toHaveLength(0)
  })

  it('paints only the range ends in the primary colour and the days between them in the accent colour', () => {
    renderWithProviders(<DateRangePicker value={value} onChange={jest.fn()} />, { dict })

    openPicker()

    const cellClasses = (day: string) => (document.querySelector(`[data-day="${day}"]`) as HTMLElement).className.split(' ')
    expect(cellClasses('2026-11-19')).toContain('!bg-primary')
    expect(cellClasses('2026-12-18')).toContain('!bg-primary')
    expect(cellClasses('2026-12-01')).toContain('!bg-accent')
    expect(cellClasses('2026-12-01')).not.toContain('!bg-primary')
  })

  it('shows two months on a wide screen, without days of neighbouring months', () => {
    mockViewport(false)
    renderWithProviders(<DateRangePicker value={value} onChange={jest.fn()} />, { dict })

    openPicker()

    expect(screen.getAllByRole('grid')).toHaveLength(2)
    expect(document.querySelectorAll('[data-outside]:not([data-hidden])')).toHaveLength(0)
  })
})
