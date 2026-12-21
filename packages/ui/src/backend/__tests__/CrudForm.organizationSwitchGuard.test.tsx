/** @jest-environment jsdom */
jest.setTimeout(15000)

const confirmDialogMock = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: confirmDialogMock,
    ConfirmDialogElement: null,
  }),
}))
jest.mock('../injection/InjectionSpot', () => ({
  __esModule: true,
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({
    triggerEvent: async (_event: string, data: Record<string, unknown>) => ({ ok: true, data }),
  }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent } from '@testing-library/react'
import { confirmOrganizationSwitch } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField } from '../CrudForm'

const dict = {
  'ui.forms.actions.save': 'Save',
  'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
  'ui.forms.unsavedChangesKeep': 'Keep editing',
  'ui.forms.organizationSwitch.discardAndSwitch': 'Discard and switch',
}

describe('CrudForm organization switch guard', () => {
  const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]

  beforeEach(() => {
    confirmDialogMock.mockReset()
  })

  function renderForm(props?: Partial<React.ComponentProps<typeof CrudForm>>) {
    return renderWithProviders(
      <CrudForm title="Form" fields={fields} initialValues={{ name: 'Alice' }} onSubmit={() => {}} {...props} />,
      { dict },
    )
  }

  async function editName(container: HTMLElement) {
    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })
  }

  it('lets the switch through without asking while the form is unchanged', async () => {
    const { unmount } = renderForm()
    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(confirmDialogMock).not.toHaveBeenCalled()
    unmount()
  })

  it('asks before discarding unsaved changes and keeps the organization when the user keeps editing', async () => {
    confirmDialogMock.mockResolvedValueOnce(false)
    const { container, unmount } = renderForm()
    await editName(container)

    let allowed: boolean | undefined
    await act(async () => {
      allowed = await confirmOrganizationSwitch()
    })

    expect(allowed).toBe(false)
    expect(confirmDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Discard unsaved changes?',
        confirmText: 'Discard and switch',
        cancelText: 'Keep editing',
        variant: 'destructive',
      }),
    )
    unmount()
  })

  it('allows the switch once the user discards the changes', async () => {
    confirmDialogMock.mockResolvedValueOnce(true)
    const { container, unmount } = renderForm()
    await editName(container)

    let allowed: boolean | undefined
    await act(async () => {
      allowed = await confirmOrganizationSwitch()
    })

    expect(allowed).toBe(true)
    unmount()
  })

  it('does not ask for an embedded form that does not track unsaved changes', async () => {
    const { container, unmount } = renderForm({ embedded: true })
    await editName(container)

    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(confirmDialogMock).not.toHaveBeenCalled()
    unmount()
  })

  it('stops asking once the form unmounts', async () => {
    const { container, unmount } = renderForm()
    await editName(container)
    unmount()

    await expect(confirmOrganizationSwitch()).resolves.toBe(true)
    expect(confirmDialogMock).not.toHaveBeenCalled()
  })
})
