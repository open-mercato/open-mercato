import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { resolveDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/resolve'
import { DateLocaleSettingsProvider } from '@open-mercato/ui/primitives/date-locale-settings'
import { DateRangePicker } from '../v2/DateRangePicker'

const dict = {
  'dashboard.v2.dateRange.apply': 'Apply',
  'dashboard.v2.dateRange.cancel': 'Cancel',
  'dashboard.v2.dateRange.preset.this_week': 'This week',
  'dashboard.v2.dateRange.preset.last_week': 'Last week',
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

  it('uses the configured date format and names calendar months in Korean', () => {
    const settings = resolveDateLocaleSettings({ tenant: { dateFormat: 'yyyy/MM/dd' } })
    renderWithProviders(
      <DateLocaleSettingsProvider value={settings}>
        <DateRangePicker value={value} onChange={jest.fn()} />
      </DateLocaleSettingsProvider>,
      { dict, locale: 'ko' },
    )
    expect(screen.getByRole('button', { name: '2026/11/19 – 2026/12/18' })).toBeVisible()
    openPicker()
    expect(screen.getAllByRole('grid')[0]).toHaveAccessibleName(/11월/)
  })

  it.each([
    ['This week', '2026-12-20', '2026-12-26'],
    ['Last week', '2026-12-13', '2026-12-19'],
  ])('uses the tenant’s Sunday week start for %s', (label, from, to) => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 11, 20, 12))
    try {
      const onChange = jest.fn()
      const settings = resolveDateLocaleSettings({ tenant: { firstDayOfWeek: 0 } })
      renderWithProviders(
        <DateLocaleSettingsProvider value={settings}>
          <DateRangePicker value={value} onChange={onChange} />
        </DateLocaleSettingsProvider>,
        { dict },
      )
      openPicker()
      fireEvent.click(screen.getByRole('button', { name: label }))
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ from, to }))
    } finally {
      jest.useRealTimers()
    }
  })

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
