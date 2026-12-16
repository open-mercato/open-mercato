/** @jest-environment jsdom */
jest.setTimeout(15000)

const pushMock = jest.fn()
const confirmDialogMock = jest.fn()
const triggerEventMock = jest.fn()
let mockInjectionSpotDataChange: (() => unknown) | null = null
let mockInjectionSpotDataChangeCalled = false

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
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
  InjectionSpot: ({ onDataChange }: { onDataChange?: (next: unknown) => void }) => {
    const React = require('react') as typeof import('react')
    React.useEffect(() => {
      if (!mockInjectionSpotDataChange || mockInjectionSpotDataChangeCalled) return
      mockInjectionSpotDataChangeCalled = true
      onDataChange?.(mockInjectionSpotDataChange())
    }, [onDataChange])
    return null
  },
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: triggerEventMock }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField } from '../CrudForm'
import { installPopStateGuardDispatcher, resetPopStateGuardDispatcherForTests } from '../unsavedNavigationGuard'

describe('CrudForm unsaved navigation guard', () => {
  const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]

  beforeEach(() => {
    pushMock.mockReset()
    confirmDialogMock.mockReset()
    confirmDialogMock.mockResolvedValue(true)
    triggerEventMock.mockReset()
    triggerEventMock.mockImplementation(async (_event: string, data: Record<string, unknown>) => ({ ok: true, data }))
    mockInjectionSpotDataChange = null
    mockInjectionSpotDataChangeCalled = false
    window.history.replaceState({}, '', '/current')
  })

  it('blocks history navigation when the user rejects the unsaved-changes prompt', async () => {
    confirmDialogMock.mockResolvedValueOnce(false)

    const { container } = renderWithProviders(
      <CrudForm title="Form" fields={fields} initialValues={{ name: 'Alice' }} onSubmit={() => {}} />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })

    await act(async () => {
      window.history.pushState({}, '', '/other')
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(confirmDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Discard unsaved changes?', variant: 'destructive' }),
    )
    expect(window.location.pathname).toBe('/current')
  })

  it('intercepts same-origin anchor clicks while the form is dirty', async () => {
    confirmDialogMock.mockResolvedValueOnce(false)

    const { container } = renderWithProviders(
      <CrudForm title="Form" fields={fields} initialValues={{ name: 'Alice' }} onSubmit={() => {}} />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })

    const anchor = document.createElement('a')
    anchor.href = '/another-page'
    document.body.appendChild(anchor)

    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    await act(async () => {
      anchor.dispatchEvent(event)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(confirmDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Discard unsaved changes?' }),
    )
    expect(event.defaultPrevented).toBe(true)

    anchor.remove()
  })

  it('lets navigation proceed without prompt when shouldBypassUnsavedChangesGuard returns true', async () => {
    const bypass = jest.fn((target: string) => target.startsWith('/products/abc/'))

    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Alice' }}
        onSubmit={() => {}}
        shouldBypassUnsavedChangesGuard={bypass}
      />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })

    const anchor = document.createElement('a')
    anchor.href = '/products/abc/variants/create'
    document.body.appendChild(anchor)

    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    await act(async () => {
      anchor.dispatchEvent(event)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(bypass).toHaveBeenCalledWith('/products/abc/variants/create')
    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)

    anchor.remove()
  })

  it('still prompts when shouldBypassUnsavedChangesGuard returns false for the target', async () => {
    confirmDialogMock.mockResolvedValueOnce(false)
    const bypass = jest.fn((target: string) => target.startsWith('/products/abc/'))

    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Alice' }}
        onSubmit={() => {}}
        shouldBypassUnsavedChangesGuard={bypass}
      />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })

    const anchor = document.createElement('a')
    anchor.href = '/products'
    document.body.appendChild(anchor)

    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    await act(async () => {
      anchor.dispatchEvent(event)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(bypass).toHaveBeenCalledWith('/products')
    expect(confirmDialogMock).toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)

    anchor.remove()
  })

  it('lets pushState navigation proceed when the bypass predicate matches the target', async () => {
    const bypass = jest.fn((target: string) => target.startsWith('/products/abc/'))

    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Alice' }}
        onSubmit={() => {}}
        shouldBypassUnsavedChangesGuard={bypass}
      />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })

    await act(async () => {
      window.history.pushState({}, '', '/products/abc/variants/create')
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(bypass).toHaveBeenCalledWith('/products/abc/variants/create')
    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/products/abc/variants/create')
  })

  it('lets an explicit cancel link navigate without the unsaved-changes prompt', async () => {
    const { container } = renderWithProviders(
      <CrudForm title="Form" fields={fields} initialValues={{ name: 'Alice' }} onSubmit={() => {}} />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })

    const anchor = document.createElement('a')
    anchor.href = '/backend/customers/companies'
    anchor.setAttribute('data-crud-form-cancel', '')
    document.body.appendChild(anchor)

    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    await act(async () => {
      anchor.dispatchEvent(event)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)

    anchor.remove()
  })

  it('keeps unsaved changes protected after Alt-clicking Cancel', async () => {
    confirmDialogMock.mockResolvedValueOnce(false)
    const { getByRole, getAllByRole } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Alice' }}
        onSubmit={() => {}}
        cancelHref="/backend/customers/companies"
      />,
      { dict: { 'ui.forms.actions.cancel': 'Cancel' } },
    )
    const input = getByRole('textbox', { name: 'Name' })
    const [cancel] = getAllByRole('link', { name: 'Cancel' })
    cancel.addEventListener('click', (event) => event.preventDefault())

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Alice edited' } })
    })
    await act(async () => {
      fireEvent.click(cancel, { altKey: true })
    })

    expect(confirmDialogMock).not.toHaveBeenCalled()

    await act(async () => {
      window.history.pushState({}, '', '/other')
    })

    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe('/current')
  })

  it('does not mark an untouched empty text field as dirty on blur before navigation', async () => {
    const { container } = renderWithProviders(
      <CrudForm title="Form" fields={fields} initialValues={{}} onSubmit={() => {}} />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement

    await act(async () => {
      fireEvent.focus(input)
      fireEvent.blur(input)
    })

    const anchor = document.createElement('a')
    anchor.href = '/another-page'
    document.body.appendChild(anchor)

    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    anchor.dispatchEvent(event)

    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)

    anchor.remove()
  })

  it('does not prompt when initialization normalizes empty values without user edits', async () => {
    mockInjectionSpotDataChange = () => ({ name: undefined, tags: [], meta: { note: null } })

    renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: '', tags: [], meta: { note: '' } }}
        injectionSpotId="customers.person"
        onSubmit={() => {}}
      />,
      {
        dict: {
          'ui.forms.actions.save': 'Save',
          'ui.forms.unsavedChangesTitle': 'Discard unsaved changes?',
        },
      },
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      window.history.pushState({}, '', '/backend/customers/people')
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/backend/customers/people')
  })

  describe('browser Back button', () => {
    const routerPopState = jest.fn()
    let goSpy: jest.SpyInstance
    let backSpy: jest.SpyInstance

    beforeEach(() => {
      resetPopStateGuardDispatcherForTests()
      installPopStateGuardDispatcher()
      routerPopState.mockReset()
      window.addEventListener('popstate', routerPopState)
      goSpy = jest.spyOn(window.history, 'go').mockImplementation(() => {})
      backSpy = jest.spyOn(window.history, 'back').mockImplementation(() => {})
    })

    afterEach(() => {
      window.removeEventListener('popstate', routerPopState)
      resetPopStateGuardDispatcherForTests()
      goSpy.mockRestore()
      backSpy.mockRestore()
    })

    const renderDirtyForm = async () => {
      const { container } = renderWithProviders(
        <CrudForm title="Form" fields={fields} initialValues={{ name: 'Alice' }} onSubmit={() => {}} />,
        { dict: { 'ui.forms.actions.save': 'Save' } },
      )
      const input = container.querySelector('[data-crud-field-id="name"] input[type="text"]') as HTMLInputElement
      await act(async () => {
        fireEvent.change(input, { target: { value: 'Alice edited' } })
      })
    }

    const firePopState = async () => {
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate', { state: { __NA: true } }))
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    it('keeps the router from handling Back and asks first when the form is dirty', async () => {
      confirmDialogMock.mockResolvedValueOnce(false)
      await renderDirtyForm()

      await firePopState()

      expect(routerPopState).not.toHaveBeenCalled()
      expect(goSpy).toHaveBeenCalledWith(1)
      expect(confirmDialogMock).toHaveBeenCalledTimes(1)
      expect(backSpy).not.toHaveBeenCalled()

      await firePopState()

      expect(routerPopState).not.toHaveBeenCalled()
      expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    })

    it('replays Back to the router once the user confirms leaving', async () => {
      let answer: (confirmed: boolean) => void = () => {}
      confirmDialogMock.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve }))
      await renderDirtyForm()

      await firePopState()
      await firePopState()

      expect(routerPopState).not.toHaveBeenCalled()
      expect(goSpy.mock.calls).toEqual([[1]])
      expect(backSpy).not.toHaveBeenCalled()

      await act(async () => {
        answer(true)
        await Promise.resolve()
      })

      expect(goSpy.mock.calls).toEqual([[1], [-1]])

      await firePopState()

      expect(routerPopState).toHaveBeenCalledTimes(1)
      expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    })

    describe('with the Navigation API', () => {
      let navigationApi: EventTarget & { currentEntry: { index: number } }

      beforeEach(() => {
        navigationApi = Object.assign(new EventTarget(), { currentEntry: { index: 3 } })
        Object.defineProperty(window, 'navigation', { configurable: true, value: navigationApi })
      })

      afterEach(() => {
        delete (window as Window & { navigation?: unknown }).navigation
      })

      const traverseTo = async (destinationIndex: number) => {
        await act(async () => {
          const navigateEvent = Object.assign(new Event('navigate'), {
            navigationType: 'traverse',
            destination: { index: destinationIndex, sameDocument: true },
          })
          navigationApi.dispatchEvent(navigateEvent)
          navigationApi.currentEntry = { index: destinationIndex }
          window.dispatchEvent(new PopStateEvent('popstate', { state: { __NA: true } }))
          await Promise.resolve()
          await Promise.resolve()
        })
      }

      it.each([
        ['Forward', 4, 1],
        ['a multi-entry jump back', 1, -2],
        ['a multi-entry jump forward', 6, 3],
      ])('reverses %s exactly and keeps the form when the user keeps editing', async (_label, destination, delta) => {
        confirmDialogMock.mockResolvedValueOnce(false)
        await renderDirtyForm()

        await traverseTo(destination)

        expect(routerPopState).not.toHaveBeenCalled()
        expect(goSpy.mock.calls).toEqual([[-delta]])
        expect(confirmDialogMock).toHaveBeenCalledTimes(1)

        await traverseTo(3)

        expect(routerPopState).not.toHaveBeenCalled()
        expect(confirmDialogMock).toHaveBeenCalledTimes(1)
        expect(goSpy.mock.calls).toEqual([[-delta]])
      })

      it.each([
        ['Forward', 4, 1],
        ['a multi-entry jump back', 1, -2],
      ])('replays %s to its real destination once the user discards', async (_label, destination, delta) => {
        let answer: (confirmed: boolean) => void = () => {}
        confirmDialogMock.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve }))
        await renderDirtyForm()

        await traverseTo(destination)
        await traverseTo(3)

        expect(goSpy.mock.calls).toEqual([[-delta]])
        expect(routerPopState).not.toHaveBeenCalled()

        await act(async () => {
          answer(true)
          await Promise.resolve()
        })

        expect(goSpy.mock.calls).toEqual([[-delta], [delta]])

        await traverseTo(destination)

        expect(routerPopState).toHaveBeenCalledTimes(1)
        expect(confirmDialogMock).toHaveBeenCalledTimes(1)
      })
    })

    it('does not intercept Back when the form is clean', async () => {
      renderWithProviders(
        <CrudForm title="Form" fields={fields} initialValues={{ name: 'Alice' }} onSubmit={() => {}} />,
        { dict: { 'ui.forms.actions.save': 'Save' } },
      )

      await firePopState()

      expect(routerPopState).toHaveBeenCalledTimes(1)
      expect(goSpy).not.toHaveBeenCalled()
      expect(confirmDialogMock).not.toHaveBeenCalled()
    })
  })
})
