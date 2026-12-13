import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DateRangePicker } from '../v2/DateRangePicker'

const dict = {
  'dashboard.v2.dateRange.apply': 'Apply',
  'dashboard.v2.dateRange.cancel': 'Cancel',
  'dashboard.v2.dateRange.invalidCustomRange': 'Choose a date range of 1 to 366 days.',
}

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
