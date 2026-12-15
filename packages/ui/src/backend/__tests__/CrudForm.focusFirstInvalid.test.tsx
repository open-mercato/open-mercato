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

const DICT = {
  'ui.forms.actions.save': 'Save',
  'ui.forms.errors.highlighted': 'Please fix the highlighted errors.',
  'ui.forms.errors.required': 'This field is required',
}

const FIELDS: CrudField[] = [
  { id: 'nickname', label: 'Nickname', type: 'text' },
  { id: 'firstName', label: 'First name', type: 'text', required: true },
  { id: 'lastName', label: 'Last name', type: 'text', required: true },
]

describe('CrudForm rejection focus for multiple invalid fields', () => {
  function renderForm(fields: CrudField[] = FIELDS) {
    const result = renderWithProviders(
      <CrudForm title="Form" fields={fields} onSubmit={() => {}} disableInitialFocus />,
      { dict: DICT },
    )
    const form = result.container.querySelector('form') as HTMLFormElement
    const input = (id: string) => result.container.querySelector(`[data-crud-field-id="${id}"] input`) as HTMLInputElement
    const errorOf = (id: string) => result.container.querySelector(`[data-crud-field-id="${id}"] .text-xs.text-status-error-text`)
    const summary = () => result.container.querySelector('[data-crud-form-error]')
    const submit = async () => {
      await act(async () => {
        fireEvent.submit(form)
      })
    }
    return { ...result, form, input, errorOf, summary, submit }
  }

  it('focuses the error summary after a submit from an action in the form', async () => {
    const { form, errorOf, summary, submit } = renderForm()
    const insideForm = document.createElement('button')
    insideForm.type = 'button'
    form.appendChild(insideForm)
    insideForm.focus()

    await submit()

    await waitFor(() => expect(errorOf('firstName')).not.toBeNull())
    await waitFor(() => expect(summary()).toHaveFocus())
  })

  it('focuses the error summary after a submit from another field', async () => {
    const { input, errorOf, summary, submit } = renderForm()
    input('nickname').focus()

    await submit()

    await waitFor(() => expect(errorOf('firstName')).not.toBeNull())
    await waitFor(() => expect(summary()).toHaveFocus())
  })

  it('focuses the summary when the first invalid field has no focusable input', async () => {
    const { input, errorOf, summary, submit } = renderForm([
      { id: 'preview', label: 'Preview', type: 'custom', required: true, component: () => <div>Mia Johnson</div> },
      { id: 'locked', label: 'Locked', type: 'text', required: true, disabled: true },
      ...FIELDS,
    ])
    input('nickname').focus()

    await submit()

    await waitFor(() => expect(errorOf('preview')).not.toBeNull())
    await waitFor(() => expect(summary()).toHaveFocus())
  })

  it('returns focus to the summary when the same submit fails again', async () => {
    const { input, errorOf, summary, submit } = renderForm()

    await submit()
    await waitFor(() => expect(summary()).toHaveFocus())
    input('nickname').focus()

    await submit()

    await waitFor(() => expect(errorOf('firstName')).not.toBeNull())
    await waitFor(() => expect(summary()).toHaveFocus())
  })

  it('keeps focus in the field being corrected and preserves the remaining inline error', async () => {
    const { input, errorOf, summary, submit } = renderForm()

    await submit()
    await waitFor(() => expect(summary()).toHaveFocus())
    input('firstName').focus()

    await act(async () => {
      fireEvent.change(input('firstName'), { target: { value: 'Mia' } })
    })

    await waitFor(() => expect(errorOf('firstName')).toBeNull())
    expect(errorOf('lastName')).not.toBeNull()
    expect(input('firstName')).toHaveFocus()
  })
})
