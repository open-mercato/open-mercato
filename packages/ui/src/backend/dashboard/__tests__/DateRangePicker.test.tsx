import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DateRangePicker } from '../v2/DateRangePicker'

it('explains an oversized range and lets the user apply a full leap year', () => {
  const onChange = jest.fn()
  renderWithProviders(
    <DateRangePicker
      value={{ preset: 'custom', from: '2024-01-01', to: '2024-12-31', compare: 'none' }}
      onChange={onChange}
    />,
    { dict: {
      'dashboard.v2.dateRange.preset.custom': 'Custom',
      'dashboard.v2.dateRange.to': 'To',
      'dashboard.v2.dateRange.apply': 'Apply',
      'dashboard.v2.dateRange.invalidCustomRange': 'Choose a date range of 1 to 366 days.',
    } },
  )
  fireEvent.click(screen.getByRole('button', { name: /Custom/ }))
  const end = screen.getByLabelText('To')
  const apply = screen.getByRole('button', { name: 'Apply' })
  fireEvent.change(end, { target: { value: '2025-01-01' } })
  expect(apply).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('366 days')
  fireEvent.change(end, { target: { value: '2024-12-31' } })
  fireEvent.click(apply)
  expect(onChange).toHaveBeenCalledWith({ preset: 'custom', from: '2024-01-01', to: '2024-12-31', compare: 'none' })
})
