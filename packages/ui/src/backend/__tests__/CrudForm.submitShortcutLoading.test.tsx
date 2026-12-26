/** @jest-environment jsdom */

const fetchCustomFieldFormStructureMock = jest.fn()
const fetchCustomFieldDefsMock = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../injection/InjectionSpot', () => ({
  __esModule: true,
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({
    triggerEvent: async (_event: string, data: unknown) => ({ ok: true, data }),
  }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))
jest.mock('../utils/customFieldForms', () => ({
  __esModule: true,
  buildFormFieldFromCustomFieldDef: () => null,
  buildFormFieldsFromCustomFields: () => [],
  fetchCustomFieldFormStructure: (...args: unknown[]) => fetchCustomFieldFormStructureMock(...args),
}))
jest.mock('../utils/customFieldDefs', () => ({
  ...jest.requireActual('../utils/customFieldDefs'),
  fetchCustomFieldDefs: (...args: unknown[]) => fetchCustomFieldDefsMock(...args),
}))

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField, type CrudFormGroup } from '../CrudForm'

const fields: CrudField[] = [
  { id: 'rate', label: 'Rate', type: 'number' },
  { id: 'status', label: 'Status', type: 'select', options: [{ value: 'open', label: 'Open' }] },
  { id: 'notes', label: 'Notes', type: 'textarea' },
]
const groups: CrudFormGroup[] = [
  { id: 'main', fields: ['rate', 'status', 'notes'] },
  { id: 'customFields', kind: 'customFields' },
]

async function renderWithPendingDefinitions(
  props: Partial<React.ComponentProps<typeof CrudForm>> = {},
  external?: React.ReactNode,
) {
  fetchCustomFieldFormStructureMock.mockReset().mockReturnValue(new Promise(() => {}))
  fetchCustomFieldDefsMock.mockReset().mockResolvedValue([])
  const onSubmit = jest.fn()
  const { container } = renderWithProviders(
    <>
      <CrudForm
        embedded
        entityId="sales.sales_tax_rate"
        fields={fields}
        groups={groups}
        onSubmit={onSubmit}
        {...props}
      />
      {external}
    </>,
    { locale: 'en', dict: {} },
  )
  await waitFor(() => expect(fetchCustomFieldFormStructureMock).toHaveBeenCalled())
  const rateInput = container.querySelector('[data-crud-field-id="rate"] input') as HTMLInputElement
  fireEvent.change(rateInput, { target: { value: '7.5' } })
  return { container, onSubmit, rateInput }
}

describe('CrudForm submit shortcut while custom field definitions are loading', () => {
  it.each([
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Cmd+Enter', { metaKey: true }],
    ['Enter', {}],
  ])('submits from a field with %s, like the enabled Save button', async (_label, modifiers) => {
    const { onSubmit, rateInput } = await renderWithPendingDefinitions()
    fireEvent.keyDown(rateInput, { key: 'Enter', ...modifiers })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ rate: 7.5 })
  })

  it('submits with Ctrl+Enter from a closed select trigger', async () => {
    const { onSubmit } = await renderWithPendingDefinitions()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  })

  it('submits with Ctrl+Enter from a textarea, which has no submit handler of its own', async () => {
    const { container, onSubmit } = await renderWithPendingDefinitions()
    const notesInput = container.querySelector('[data-crud-field-id="notes"] textarea') as HTMLTextAreaElement
    fireEvent.keyDown(notesInput, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  })

  it('still validates required custom fields the form has not rendered yet', async () => {
    const { onSubmit, rateInput } = await renderWithPendingDefinitions()
    fetchCustomFieldDefsMock.mockResolvedValue([
      { key: 'tax_code', kind: 'text', label: 'Tax code', validation: [{ rule: 'required', message: 'Required' }] },
    ])
    fireEvent.keyDown(rateInput, { key: 'Enter', ctrlKey: true })
    expect(await screen.findByText('Required')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('stays blocked when the host disables its own submit button', async () => {
    const { onSubmit, rateInput } = await renderWithPendingDefinitions(
      { formId: 'host-form', hideFooterActions: true },
      <button type="submit" form="host-form" disabled>Save</button>,
    )
    const requestSubmit = jest.spyOn(HTMLFormElement.prototype, 'requestSubmit')
    try {
      fireEvent.keyDown(rateInput, { key: 'Enter', ctrlKey: true })
      expect(requestSubmit).not.toHaveBeenCalled()
    } finally {
      requestSubmit.mockRestore()
    }
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
