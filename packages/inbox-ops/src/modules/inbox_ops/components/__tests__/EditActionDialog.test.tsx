/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EditActionDialog } from '../proposals/EditActionDialog'

const mockSave = jest.fn()
const mockFlash = jest.fn()
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = ((value: unknown) => JSON.parse(JSON.stringify(value))) as typeof structuredClone
}
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (_: string, fallback: string) => fallback }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => mockSave(...args),
  withScopedApiRequestHeaders: (_: unknown, operation: () => unknown) => operation(),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => unknown }) => operation() }),
}))
jest.mock('../proposals/ActionCard', () => ({ useActionDescriptionResolver: () => () => 'Review' }))

it('drops the old line ID when changing a quantity adjustment to a different item', async () => {
  jest.clearAllMocks()
  const onSaved = jest.fn()
  const action = {
    id: 'a', proposalId: 'p', actionType: 'update_order' as const, sortOrder: 0, description: 'Order', confidence: '0.95',
    status: 'pending', payload: { orderNumber: 'O1', quantityChanges: [{ lineItemId: 'old', lineItemName: 'First', newQuantity: '2' }] },
  }
  render(<EditActionDialog action={action} actionTypeLabels={{}} onClose={jest.fn()} onSaved={onSaved} />)
  fireEvent.change(screen.getByLabelText('Line Item'), { target: { value: 'Second' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
  expect(JSON.parse(mockSave.mock.calls[0][1].body).payload.quantityChanges).toEqual([{ lineItemName: 'Second', newQuantity: '2' }])
})

it.each(['create_quote', 'create_order'] as const)('corrects %s identity and decimal prices before submitting', async (actionType) => {
  jest.clearAllMocks()
  const onSaved = jest.fn()
  const action = {
    id: 'a', proposalId: 'p', actionType, sortOrder: 0, description: 'Order', confidence: '0.95', status: 'pending',
    payload: {
      customerName: 'Buyer', customerReference: 'Old', currencyCode: 'PLN',
      lineItems: [{ productId: 'old', variantId: 'old', productName: 'Item', sku: 'A', quantity: '2', unitPrice: '1' }],
    },
  }
  render(<EditActionDialog action={action} actionTypeLabels={{}} onClose={jest.fn()} onSaved={onSaved} />)
  const save = screen.getByRole('button', { name: 'Save Changes' })
  const price = screen.getByLabelText('Price 1')
  fireEvent.change(price, { target: { value: '4,2,5' } })
  fireEvent.click(save)
  expect(mockFlash).toHaveBeenCalledWith('Enter a valid nonnegative price for line 1.', 'error')
  expect(mockSave).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Customer reference'), { target: { value: 'Corrected' } })
  fireEvent.change(screen.getByLabelText('SKU 1'), { target: { value: 'B' } })
  fireEvent.change(price, { target: { value: '4,25' } })
  fireEvent.click(save)
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
  expect(JSON.parse(mockSave.mock.calls[0][1].body).payload).toEqual({
    customerName: 'Buyer', customerReference: 'Corrected', currencyCode: 'PLN',
    lineItems: [{ productName: 'Item', sku: 'B', quantity: '2', unitPrice: '4.25' }],
  })
})
