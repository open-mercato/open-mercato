/** @jest-environment jsdom */
jest.setTimeout(15000)

// `submitDisabled` keeps the Save buttons visible but disabled while a host-side
// precondition is unmet. FormActionButtons already supported `submit.disabled`,
// but CrudForm never passed it, so hosts had to hide the actions and draw their own.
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
  useInjectionSpotEvents: () => ({ triggerEvent: jest.fn(async () => ({ ok: true, data: {} })) }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField, type CrudFormGroup } from '../CrudForm'

const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]
const groups: CrudFormGroup[] = [{ id: 'details', title: 'Details', column: 1, fields: ['name'] }]

type Layout = 'single' | 'grouped'
const LAYOUTS: Layout[] = ['single', 'grouped']

function renderForm(options: { layout: Layout; submitDisabled?: boolean; onSubmit: jest.Mock }) {
  const form = (submitDisabled: boolean | undefined) => (
    <CrudForm
      title="Record"
      fields={fields}
      groups={options.layout === 'grouped' ? groups : undefined}
      initialValues={{ name: 'Acme' }}
      submitLabel="Save record"
      submitDisabled={submitDisabled}
      onSubmit={options.onSubmit}
    />
  )
  const view = renderWithProviders(form(options.submitDisabled))
  return { ...view, rerenderWith: (submitDisabled: boolean | undefined) => view.rerender(form(submitDisabled)) }
}

function submitButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button[type="submit"]'))
}

function nameInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="text"]')
  expect(input).not.toBeNull()
  return input!
}

describe('CrudForm submitDisabled', () => {
  it.each(LAYOUTS)('%s layout: disables the header and footer submit buttons', async (layout) => {
    const { container } = renderForm({ layout, submitDisabled: true, onSubmit: jest.fn() })

    await waitFor(() => expect(submitButtons(container)).toHaveLength(2))
    for (const button of submitButtons(container)) {
      expect(button).toHaveTextContent('Save record')
      expect(button).toBeDisabled()
    }
  })

  it.each(LAYOUTS)('%s layout: ignores Enter, Ctrl+Enter and a form submit event', async (layout) => {
    const onSubmit = jest.fn()
    const { container } = renderForm({ layout, submitDisabled: true, onSubmit })
    await waitFor(() => expect(submitButtons(container)).toHaveLength(2))

    const input = nameInput(container)
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
      fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
      fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    })
    // The submit pipeline is async (injection events run first): give it time to reach onSubmit.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
    })

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it.each(LAYOUTS)('%s layout: leaves submit enabled without the prop', async (layout) => {
    const onSubmit = jest.fn()
    const { container } = renderForm({ layout, onSubmit })
    await waitFor(() => expect(submitButtons(container)).toHaveLength(2))
    for (const button of submitButtons(container)) {
      expect(button).toBeEnabled()
    }

    await act(async () => {
      fireEvent.keyDown(nameInput(container), { key: 'Enter', ctrlKey: true })
    })

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  })

  it('submits again once the host clears submitDisabled', async () => {
    const onSubmit = jest.fn()
    const { container, rerenderWith } = renderForm({ layout: 'single', submitDisabled: true, onSubmit })
    await waitFor(() => expect(submitButtons(container)).toHaveLength(2))

    rerenderWith(false)

    await waitFor(() => {
      for (const button of submitButtons(container)) expect(button).toBeEnabled()
    })
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  })
})
