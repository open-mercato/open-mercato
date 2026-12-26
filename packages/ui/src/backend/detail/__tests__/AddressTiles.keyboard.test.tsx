import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { AddressTiles } from '../AddressTiles'
import type { AddressEditorDraft } from '../AddressEditor'

jest.mock('@open-mercato/ui/backend/detail', () => ({
  TabEmptyState: ({ action }: { action: { label: string; onClick: () => void } }) => (
    <button onClick={action.onClick}>{action.label}</button>
  ),
}))

jest.mock('../AddressEditor', () => ({
  __esModule: true,
  default: ({ value, onChange, children }: {
    value: AddressEditorDraft
    onChange: (next: AddressEditorDraft) => void
    children?: React.ReactNode
  }) => (
    <>
      <input aria-label="Label" value={value.name} onChange={(event) => onChange({ ...value, name: event.target.value })} />
      <input aria-label="Postcode" value={value.postalCode} onChange={(event) => onChange({ ...value, postalCode: event.target.value })} />
      <input aria-label="Street" value={value.addressLine1} onChange={(event) => onChange({ ...value, addressLine1: event.target.value })} />
      <input aria-label="Recipient name" value={value.recipientName ?? ''} onChange={(event) => onChange({ ...value, recipientName: event.target.value })} />
      <input aria-label="Phone" value={value.phone ?? ''} onChange={(event) => onChange({ ...value, phone: event.target.value })} />
      <input aria-label="Nested selector" onKeyDown={(event) => event.preventDefault()} />
      {children}
    </>
  ),
}))

function renderTiles() {
  const onCreate = jest.fn(async () => undefined)
  renderWithProviders(
    <AddressTiles
      addresses={[]}
      onCreate={onCreate}
      t={(_key, fallback) => fallback ?? ''}
      emptyLabel="No addresses"
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Add address' }))
  return onCreate
}

describe('AddressTiles keyboard actions', () => {
  it('distinguishes cleared optional values from fields that have always been empty', async () => {
    const onUpdate = jest.fn()
    renderWithProviders(
      <AddressTiles
        addresses={[{ id: 'a1', addressLine1: '1 Main Street', name: 'HQ', postalCode: '30120' }]}
        onCreate={jest.fn()}
        onUpdate={onUpdate}
        t={(_key, fallback) => fallback ?? _key}
        emptyLabel="Empty"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit address' }))
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Postcode'), { target: { value: '  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update address' }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('a1', expect.objectContaining({ name: null, postalCode: null })))
    expect(onUpdate.mock.calls[0][1].addressLine2).toBeUndefined()
  })

  it('cancels and discards an unsaved draft with Escape', () => {
    const onCreate = renderTiles()
    fireEvent.change(screen.getByRole('textbox', { name: 'Label' }), { target: { value: 'Unsaved' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Label' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Label' })).not.toBeInTheDocument()
    expect(onCreate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add address' }))
    expect(screen.getByRole('textbox', { name: 'Label' })).toHaveValue('')
  })

  it('keeps the form open when a nested layer handled Escape', () => {
    renderTiles()
    fireEvent.change(screen.getByRole('textbox', { name: 'Label' }), { target: { value: 'Keep draft' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Nested selector' }), { key: 'Escape' })
    expect(screen.getByRole('textbox', { name: 'Label' })).toHaveValue('Keep draft')
  })

  it('still submits a valid draft with Ctrl+Enter', async () => {
    const onCreate = renderTiles()
    fireEvent.change(screen.getByRole('textbox', { name: 'Street' }), { target: { value: '1 Main Street' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Street' }), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ addressLine1: '1 Main Street' })))
  })

  it('clears an address custom value with Ctrl+Enter and leaves untouched keys out of the patch', async () => {
    const onUpdate = jest.fn(async () => undefined)
    renderWithProviders(
      <AddressTiles
        addresses={[{ id: 'address-1', addressLine1: '1 Main Street', customValues: { delivery_note: 'North gate', parked_field: 'Keep this' } }]}
        onCreate={() => {}}
        onUpdate={onUpdate}
        t={(_key, fallback) => fallback ?? ''}
        emptyLabel="No addresses"
        customFields={{
          structure: {
            entityId: 'customers:customer_address',
            status: 'ready',
            fields: [{ id: 'delivery_note', type: 'text', label: 'Delivery note' }],
            definitions: [{ key: 'delivery_note', kind: 'text' }],
            retry: () => {},
          },
          labels: { loading: 'Loading fields', error: 'Field error', retry: 'Retry' },
          renderValues: () => null,
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit address' }))
    const note = screen.getByRole('textbox', { name: 'Delivery note' })
    expect(note).toHaveValue('North gate')
    fireEvent.change(note, { target: { value: '' } })
    fireEvent.keyDown(note, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('address-1', expect.objectContaining({
      customValues: { delivery_note: null },
    })))
    expect(screen.queryByRole('textbox', { name: 'Delivery note' })).not.toBeInTheDocument()
  })

  it('sends null when a displayed contact field is cleared on edit', async () => {
    const onUpdate = jest.fn(async () => undefined)
    renderWithProviders(
      <AddressTiles
        addresses={[{ id: 'a1', addressLine1: '1 Main Street', recipientName: 'Alice', phone: '+1 555', isPrimary: true }]}
        onCreate={jest.fn(async () => undefined)}
        onUpdate={onUpdate}
        t={(_key, fallback) => fallback ?? ''}
        emptyLabel="No addresses"
        showRecipientNameField
        showPhoneField
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit address' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Recipient name' }), { target: { value: '' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Phone' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update address' }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith('a1', expect.objectContaining({ recipientName: null, phone: null })))
  })

  it('does not send contact fields a host never displays', async () => {
    const onUpdate = jest.fn(async () => undefined)
    renderWithProviders(
      <AddressTiles
        addresses={[{ id: 'a1', addressLine1: '1 Main Street', recipientName: 'Alice', phone: '+1 555', isPrimary: true }]}
        onCreate={jest.fn(async () => undefined)}
        onUpdate={onUpdate}
        t={(_key, fallback) => fallback ?? ''}
        emptyLabel="No addresses"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit address' }))
    fireEvent.click(screen.getByRole('button', { name: 'Update address' }))
    await waitFor(() => expect(onUpdate).toHaveBeenCalled())
    const payload = onUpdate.mock.calls[0][1] as Record<string, unknown>
    expect(payload.recipientName).toBeUndefined()
    expect(payload.phone).toBeUndefined()
  })
})
