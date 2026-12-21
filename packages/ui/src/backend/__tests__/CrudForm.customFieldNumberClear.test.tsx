/** @jest-environment jsdom */
jest.setTimeout(15000)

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
  useInjectionSpotEvents: () => ({ triggerEvent: jest.fn() }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField } from '../CrudForm'
import { collectCustomFieldValues } from '../utils/customFieldValues'

const dict = { 'ui.forms.actions.save': 'Save' }
const fields: CrudField[] = [
  { id: 'cf_qa_int', label: 'QA int', type: 'number' },
  { id: 'amount', label: 'Amount', type: 'number' },
]

async function clearAndSubmit(container: HTMLElement, fieldId: string) {
  const input = container.querySelector(`[data-crud-field-id="${fieldId}"] input`) as HTMLInputElement
  expect(input).not.toBeNull()
  await act(async () => {
    fireEvent.change(input, { target: { value: '' } })
  })
  await act(async () => {
    fireEvent.blur(input)
  })
  await act(async () => {
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
  })
}

describe('CrudForm numeric custom field clear (issue #13538)', () => {
  it('submits an explicit null for an emptied numeric custom field so the payload clears it', async () => {
    const onSubmit = jest.fn()
    const { container } = renderWithProviders(
      <CrudForm title="Form" fields={fields} onSubmit={onSubmit} initialValues={{ cf_qa_int: 22, amount: 5 }} />,
      { dict },
    )

    await clearAndSubmit(container, 'cf_qa_int')

    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const submitted = onSubmit.mock.calls[0][0] as Record<string, unknown>
    expect(submitted.cf_qa_int).toBeNull()
    expect(collectCustomFieldValues(submitted)).toEqual({ qa_int: null })
  })

  it('keeps undefined clear semantics for a regular numeric field', async () => {
    const onSubmit = jest.fn()
    const { container } = renderWithProviders(
      <CrudForm title="Form" fields={fields} onSubmit={onSubmit} initialValues={{ cf_qa_int: 22, amount: 5 }} />,
      { dict },
    )

    await clearAndSubmit(container, 'amount')

    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect((onSubmit.mock.calls[0][0] as Record<string, unknown>).amount).toBeUndefined()
  })
})
