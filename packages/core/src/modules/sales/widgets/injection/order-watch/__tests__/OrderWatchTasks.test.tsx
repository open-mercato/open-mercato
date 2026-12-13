/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, within, waitFor } from '@testing-library/react'

const mockApi = jest.fn()
const mockCreate = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => mockApi(...args) }))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: (...args: unknown[]) => mockCreate(...args) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key, useLocale: () => 'en' }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useCurrentOrganization: () => ({ id: 'org' }) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({ ErrorMessage: ({ label }: { label: string }) => <p>{label}</p> }))
const mockModuleEnabled = jest.fn<boolean | null, [string]>(() => true)
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: (moduleId: string) => mockModuleEnabled(moduleId) }))
jest.mock('@open-mercato/core/modules/customers/components/detail/DealOwnerSelect', () => ({
  DealOwnerSelect: ({ onChange }: { onChange: (id: string) => void }) => <button type="button" onClick={() => onChange('user-1')}>Choose owner</button>,
}))
import { OrderWatchTasks } from '../OrderWatchTasks'

beforeEach(() => {
  mockApi.mockReset()
  mockCreate.mockReset()
  mockModuleEnabled.mockReset()
  mockModuleEnabled.mockReturnValue(true)
})

it('shows the plain order list and requests no follow-ups when the customers module is off', () => {
  mockModuleEnabled.mockReturnValue(false)
  render(<OrderWatchTasks orders={[{ id: 'one', orderNumber: 'SO-1', customerId: 'A' }]} fallback={<p>SO-1 plain</p>} />)
  expect(screen.getByText('SO-1 plain')).toBeTruthy()
  expect(mockModuleEnabled).toHaveBeenCalledWith('customers')
  expect(mockApi).not.toHaveBeenCalled()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('preserves existing ownership, keeps unrelated customers apart and requires confirmation', async () => {
  const orders = [
    { id: 'one', orderNumber: 'SO-1', customerId: 'A' },
    { id: 'two', orderNumber: 'SO-2', customerId: 'A' },
    { id: 'three', orderNumber: 'SO-3', customerId: 'B' },
    { id: 'four', orderNumber: 'SO-4', customerId: 'B' },
  ]
  mockApi.mockResolvedValue({ ok: true, result: { canCreate: true, orderIds: orders.map(order => order.id), assignments: [{ orderId: 'four', taskId: 'task', owner: 'Alex', dueDate: null }] } })
  render(<OrderWatchTasks orders={orders} />)
  expect(await screen.findByText('Alex')).toBeTruthy()
  expect(screen.getByRole('checkbox', { name: 'SO-4' })).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'SO-1' }))
  expect(screen.getByRole('checkbox', { name: 'SO-3' })).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'SO-2' }))
  fireEvent.click(screen.getByRole('button', { name: 'dashboards.watchTasks.create' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByRole('link', { name: 'SO-2' })).toHaveAttribute('href', '/backend/sales/orders/two')
  expect(mockCreate).not.toHaveBeenCalled()
  const submit = dialog.getByRole('button', { name: 'dashboards.watchTasks.create' })
  expect(submit).toBeDisabled()
  fireEvent.click(dialog.getByRole('button', { name: 'Choose owner' }))
  fireEvent.change(dialog.getByLabelText('dashboards.watchTasks.due'), { target: { value: '2027-01-15' } })
  fireEvent.click(submit)
  await waitFor(() => expect(mockCreate).toHaveBeenCalledWith('sales/order-follow-ups', expect.objectContaining({
    orderIds: ['one', 'two'], ownerUserId: 'user-1', dueDate: '2027-01-15',
  }), expect.anything()))
})

describe('due dates of all-day follow-ups', () => {
  const originalTimezone = process.env.TZ

  afterEach(() => {
    process.env.TZ = originalTimezone
  })

  it('shows the calendar day the task is due on to a viewer in another timezone', async () => {
    process.env.TZ = 'America/New_York'
    expect(new Date('2027-01-15T00:00:00.000Z').getDate()).toBe(14)
    const orders = [{ id: 'one', orderNumber: 'SO-1', customerId: 'A' }]
    mockApi.mockResolvedValue({ ok: true, result: { canCreate: false, orderIds: ['one'], assignments: [
      { orderId: 'one', taskId: 'task', owner: 'Alex', dueDate: '2027-01-15', allDay: true },
    ] } })

    render(<OrderWatchTasks orders={orders} />)

    const due = await screen.findByText('1/15/2027')
    expect(due.tagName).toBe('TIME')
    expect(due).toHaveAttribute('dateTime', '2027-01-15')
  })
})
