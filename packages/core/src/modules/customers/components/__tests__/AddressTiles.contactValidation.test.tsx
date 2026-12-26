/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { addressUpdateSchema } from '../../data/validators'
import type { AddressEditorDraft } from '../AddressEditor'
import { CustomerAddressTiles, type Translator } from '../AddressTiles'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: { addressFormat: 'line_first' } })),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))
jest.mock('../detail/hooks/useAddressTypes', () => ({
  useAddressTypes: () => ({ options: [], map: new Map(), loading: false }),
}))
jest.mock('../detail/hooks/useCustomerDictionary', () => ({
  ensureCustomerDictionary: jest.fn(),
  invalidateCustomerDictionary: jest.fn(),
}))
jest.mock('../AddressEditor', () => ({
  __esModule: true,
  default: ({ value, onChange, errors }: {
    value: AddressEditorDraft
    onChange: (value: AddressEditorDraft) => void
    errors: Record<string, string>
  }) => (
    <div>
      {(['addressLine1', 'recipientName', 'phone', 'addressLine2', 'postalCode'] as const).map((field) => (
        <label key={field}>
          {field}
          <input aria-label={field} value={value[field] ?? ''} onChange={(event) => onChange({ ...value, [field]: event.target.value })} />
          {errors[field] ? <span role="alert">{errors[field]}</span> : null}
        </label>
      ))}
    </div>
  ),
}))

const translate: Translator = (key, fallback, params) => (
  key.endsWith('.tooLong') ? `${params?.field} max ${params?.max}` : fallback ?? key
)

describe('CustomerAddressTiles contact validation', () => {
  it('clears previously saved optional fields through the update schema', async () => {
    const onUpdate = jest.fn()
    const id = '550e8400-e29b-41d4-a716-4466554400a1'
    renderWithProviders(
      <CustomerAddressTiles
        addresses={[{ id, addressLine1: '10 Main Street', addressLine2: 'Floor 4', postalCode: '12345' }]}
        onCreate={jest.fn()}
        onUpdate={onUpdate}
        t={translate}
        emptyLabel="Empty"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'customers.people.detail.addresses.editAction' }))
    for (const field of ['addressLine2', 'postalCode']) {
      fireEvent.change(await screen.findByLabelText(field), { target: { value: '  ' } })
    }
    fireEvent.click(screen.getByRole('button', { name: 'customers.people.detail.addresses.update' }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1))
    const payload = addressUpdateSchema.parse({ id, ...onUpdate.mock.calls[0][1] })
    expect(payload).toMatchObject({ addressLine1: '10 Main Street', addressLine2: null, postalCode: null })
    expect(payload).not.toHaveProperty('flatNumber')
  })

  it.each([['recipientName', 200], ['phone', 50]] as const)(
    'keeps an over-limit %s draft open until corrected',
    async (field, maximum) => {
      const onCreate = jest.fn()
      renderWithProviders(<CustomerAddressTiles addresses={[]} onCreate={onCreate} t={translate} emptyLabel="Empty" />)
      fireEvent.click(screen.getByRole('button', { name: 'customers.people.detail.addresses.add' }))
      await waitFor(() => expect(screen.queryByText('Loading address preferences…')).not.toBeInTheDocument())
      fireEvent.change(screen.getByLabelText('addressLine1'), { target: { value: '10 Example Street' } })
      fireEvent.change(screen.getByLabelText(field), { target: { value: 'x'.repeat(maximum + 1) } })
      fireEvent.click(screen.getByRole('button', { name: 'customers.people.detail.addresses.save' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(`max ${maximum}`)
      expect(onCreate).not.toHaveBeenCalled()
      expect(screen.getByLabelText('addressLine1')).toHaveValue('10 Example Street')
      const corrected = 'x'.repeat(maximum)
      fireEvent.change(screen.getByLabelText(field), { target: { value: `  ${corrected}  ` } })
      fireEvent.click(screen.getByRole('button', { name: 'customers.people.detail.addresses.save' }))
      await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ addressLine1: '10 Example Street', [field]: corrected })))
    },
  )
})
