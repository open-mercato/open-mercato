/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { z } from 'zod'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField } from '../CrudForm'
import { createCrudFormError } from '../utils/serverErrors'

const pushMock = jest.fn()
const replaceMock = jest.fn()
const confirmMock = jest.fn(async () => false)
const flashMock = jest.fn()
const triggerEventMock = jest.fn(async (_event: string, data: unknown) => ({ ok: true, data }))

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
    prefetch: jest.fn(),
    refresh: jest.fn(),
  }),
  usePathname: () => '/backend/example',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('../confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: confirmMock,
    ConfirmDialogElement: null,
  }),
}))

jest.mock('../FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('../injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: (...args: [string, unknown]) => triggerEventMock(...args) }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('../utils/customFieldForms', () => ({
  ...jest.requireActual('../utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [], metadata: {} }),
}))

jest.mock('../utils/customFieldDefs', () => ({
  ...jest.requireActual('../utils/customFieldDefs'),
  fetchCustomFieldDefs: async () => [],
}))

async function submitForm(container: HTMLElement) {
  await act(async () => {
    fireEvent.submit(container.querySelector('form')!)
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry)
    }
  }
  return value
}

describe('CrudForm reliability (UI-01, UI-03, UI-04, UI-05, UI-07)', () => {
  beforeEach(() => {
    pushMock.mockReset()
    replaceMock.mockReset()
    confirmMock.mockReset().mockResolvedValue(false)
    flashMock.mockReset()
    triggerEventMock.mockReset().mockImplementation(async (_event: string, data: unknown) => ({ ok: true, data }))
  })

  it('UI-01: keeps edits typed during an in-flight save dirty, suspends redirect, and persists them on a second save', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const payloads: string[] = []
    const dirtyHistory: boolean[] = []
    const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]

    const view = renderWithProviders(
      <CrudForm
        title="Service"
        fields={fields}
        initialValues={{ name: 'A' }}
        successRedirect="/backend/saved"
        onDirtyChange={(dirty) => dirtyHistory.push(dirty)}
        onSubmit={async (values) => {
          payloads.push(String(values.name))
          if (payloads.length === 1) await firstWrite.promise
        }}
      />,
    )

    const input = view.getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'B' } })
    await submitForm(view.container)
    await submitForm(view.container) // duplicate submit while in flight is ignored
    expect(payloads).toEqual(['B'])

    // Edit while B is still in flight
    fireEvent.change(input, { target: { value: 'C' } })

    await act(async () => {
      firstWrite.resolve()
    })

    // B succeeded, but C was never sent — form stays dirty and does not redirect
    expect(input.value).toBe('C')
    expect(dirtyHistory).toEqual([false, true])
    expect(pushMock).not.toHaveBeenCalled()

    // Leave protection is active immediately for C
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)

    // Deliberate second save persists C and then redirects
    await submitForm(view.container)
    expect(payloads).toEqual(['B', 'C'])
    expect(pushMock).toHaveBeenCalledWith('/backend/saved')
  })

  it('UI-01: advances optimistic-lock expected updatedAt from the first save response so a second save after in-flight edit does not self-409', async () => {
    const { apiCall } = await import('../utils/apiCall')
    const sentHeaders: Array<string | null> = []
    const originalFetch = global.fetch
    let callNum = 0
    global.fetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      callNum += 1
      const headers = new Headers(init?.headers)
      sentHeaders.push(headers.get('x-om-ext-optimistic-lock-expected-updated-at'))
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-om-optimistic-lock-updated-at': callNum === 1 ? '2026-12-14T10:01:00.000Z' : '2026-12-14T10:02:00.000Z',
        },
      })
    }) as typeof global.fetch

    try {
      const firstWrite = Promise.withResolvers<void>()
      const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]
      const view = renderWithProviders(
        <CrudForm
          title="Service"
          fields={fields}
          initialValues={{ id: 'svc-1', name: 'A', updatedAt: '2026-12-14T10:00:00.000Z' }}
          successRedirect="/backend/saved"
          onSubmit={async () => {
            if (sentHeaders.length === 0) {
              await apiCall('/api/catalog/services', { method: 'PUT', body: '{}' })
              await firstWrite.promise
            } else {
              await apiCall('/api/catalog/services', { method: 'PUT', body: '{}' })
            }
          }}
        />,
      )

      const input = view.getByRole('textbox')
      fireEvent.change(input, { target: { value: 'B' } })
      await submitForm(view.container)
      fireEvent.change(input, { target: { value: 'C' } })
      await act(async () => { firstWrite.resolve() })
      expect(pushMock).not.toHaveBeenCalled()

      await submitForm(view.container)
      expect(sentHeaders).toEqual(['2026-12-14T10:00:00.000Z', '2026-12-14T10:01:00.000Z'])
      expect(pushMock).toHaveBeenCalledWith('/backend/saved')
    } finally {
      global.fetch = originalFetch
    }
  })

  it('UI-01: ends the post-save navigation bypass immediately on the next edit', async () => {
    const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]
    const view = renderWithProviders(
      <CrudForm title="Item" fields={fields} initialValues={{ name: 'A' }} onSubmit={async () => {}} />,
    )

    const warns = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }

    const input = view.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'B' } })
    expect(warns()).toBe(true)

    await submitForm(view.container)
    expect(warns()).toBe(false)

    // Immediate edit right after save must re-enable leave warning without waiting 1,500 ms
    fireEvent.change(input, { target: { value: 'C' } })
    expect(warns()).toBe(true)
  })

  it('UI-03: isolates record identities A -> B -> A, drops omitted keys, and ignores late responses from A', async () => {
    const firstWrite = Promise.withResolvers<void>()
    const payloads: Array<Record<string, unknown>> = []
    const fields: CrudField[] = [
      { id: 'name', label: 'Name', type: 'text' },
      { id: 'notes', label: 'Notes', type: 'text' },
    ]

    const build = (initialValues: Record<string, unknown>) => (
      <CrudForm
        title="Record"
        fields={fields}
        resourceId={String(initialValues.id)}
        initialValues={initialValues}
        successRedirect="/backend/list"
        onSubmit={async (values) => {
          payloads.push({ ...values })
          if (values.id === 'A' && payloads.length === 1) await firstWrite.promise
        }}
      />
    )

    const view = renderWithProviders(build({ id: 'A', name: 'Alice', notes: 'A only' }))
    const getBoxes = () => view.getAllByRole('textbox') as HTMLInputElement[]
    fireEvent.change(getBoxes()[0], { target: { value: 'Typed A' } })
    await submitForm(view.container)

    // Switch identity to B (without notes) while A's save is still pending
    view.rerender(build({ id: 'B', name: 'Ben' }))
    await act(async () => {})

    expect(getBoxes().map((box) => box.value)).toEqual(['Ben', ''])

    // Late response from A resolves after switch to B: must NOT redirect or corrupt B
    await act(async () => {
      firstWrite.resolve()
    })
    expect(pushMock).not.toHaveBeenCalled()

    await submitForm(view.container)
    expect(payloads[1]).toEqual({ id: 'B', name: 'Ben' })

    // Switch back to A -> cleanly restores A
    view.rerender(build({ id: 'A', name: 'Alice', notes: 'A only' }))
    await act(async () => {})
    expect(getBoxes().map((box) => box.value)).toEqual(['Alice', 'A only'])
  })

  it('UI-04: never mutates deeply frozen caller objects on dot-path edits or refresh and refreshes untouched nested paths', async () => {
    const schema = z.object({
      metadata: z.object({
        category: z.string().min(4, 'Longer'),
        region: z.string().optional(),
      }),
    })
    const fields: CrudField[] = [{ id: 'metadata.category', label: 'Category', type: 'text' }]
    const payloads: Array<Record<string, unknown>> = []

    const original = deepFreeze({ id: 'A', metadata: { category: 'Sales', region: 'EU' } })
    const view = renderWithProviders(
      <CrudForm
        title="Nested"
        fields={fields}
        schema={schema}
        initialValues={original}
        onSubmit={async (values) => {
          payloads.push(values)
        }}
      />,
    )

    const input = view.getByRole('textbox') as HTMLInputElement
    expect(input.value).toBe('Sales')

    fireEvent.change(input, { target: { value: 'IT' } })
    await act(async () => {
      fireEvent.blur(input)
    })
    await submitForm(view.container)
    expect(original.metadata.category).toBe('Sales')
    expect(payloads).toHaveLength(0)

    // Clean form receiving a same-record nested refresh displays and submits the renewed value without mutating caller data
    view.unmount()
    const cleanInitial = deepFreeze({ id: 'A', metadata: { category: 'Sales', region: 'EU' } })
    const cleanRefreshed = deepFreeze({ id: 'A', metadata: { category: 'Support', region: 'US' } })
    const view2 = renderWithProviders(
      <CrudForm
        title="Nested"
        fields={fields}
        schema={schema}
        initialValues={cleanInitial}
        onSubmit={async (values) => {
          payloads.push(values)
        }}
      />,
    )
    view2.rerender(
      <CrudForm
        title="Nested"
        fields={fields}
        schema={schema}
        initialValues={cleanRefreshed}
        onSubmit={async (values) => {
          payloads.push(values)
        }}
      />,
    )
    await act(async () => {})
    expect((view2.getByRole('textbox') as HTMLInputElement).value).toBe('Support')
    await submitForm(view2.container)
    expect(cleanRefreshed.metadata.category).toBe('Support')
    expect(payloads).toEqual([{ metadata: { category: 'Support', region: 'US' } }])
  })

  it('UI-05: ignores stale async blur and submit validation responses for fields already edited while preserving errors on unchanged fields', async () => {
    const delayedBlur = Promise.withResolvers<void>()
    const schema = z.object({ name: z.string().min(4, 'Too short') })
    triggerEventMock.mockImplementation(async (event: string, data: unknown) => {
      if (event === 'transformValidation') {
        await delayedBlur.promise
      }
      return { ok: true, data }
    })

    const blurView = renderWithProviders(
      <CrudForm
        title="Blur"
        fields={[{ id: 'name', label: 'Name', type: 'text' }]}
        initialValues={{ name: 'Valid' }}
        schema={schema}
        injectionSpotId="crud-form:sample"
      />,
    )

    const blurBox = blurView.getByRole('textbox')
    fireEvent.change(blurBox, { target: { value: 'XX' } })
    fireEvent.blur(blurBox)
    fireEvent.change(blurBox, { target: { value: 'Correct' } })
    fireEvent.blur(blurBox)

    await act(async () => {
      delayedBlur.resolve()
    })
    expect(blurView.container.textContent).not.toContain('Too short')
    blurView.unmount()

    // Slow submit failure with two rejected fields: edit one during save, keep the other unchanged
    triggerEventMock.mockImplementation(async (_event: string, data: unknown) => ({ ok: true, data }))
    const pendingSubmit = Promise.withResolvers<void>()
    const submitView = renderWithProviders(
      <CrudForm
        title="SlowReject"
        fields={[
          { id: 'name', label: 'Name', type: 'text' },
          { id: 'code', label: 'Code', type: 'text' },
        ]}
        initialValues={{ name: 'Start', code: 'BAD' }}
        onSubmit={async () => {
          await pendingSubmit.promise
        }}
      />,
    )
    const [nameBox, codeBox] = submitView.getAllByRole('textbox')
    fireEvent.change(nameBox, { target: { value: 'Rejected' } })
    await submitForm(submitView.container)
    // User edits name while submit is in flight, leaves code unchanged
    fireEvent.change(nameBox, { target: { value: 'Corrected' } })

    await act(async () => {
      pendingSubmit.reject(createCrudFormError('Validation failed', {
        name: 'Rejected is taken',
        code: 'Code is invalid',
      }))
    })

    expect(submitView.container.textContent).not.toContain('Rejected is taken')
    expect(submitView.container.textContent).toContain('Code is invalid')
    expect((codeBox as HTMLInputElement).value).toBe('BAD')
  })

  it('UI-07: distinguishes follow-up errors from write failures and retries only the follow-up without duplicating writes', async () => {
    for (const mode of ['postSave', 'redirect'] as const) {
      flashMock.mockClear()
      pushMock.mockClear()
      const saveErrorListener = jest.fn()
      window.addEventListener('om:crud-save-error', saveErrorListener)

      let attempts = 0
      const onSubmit = jest.fn(async () => ({ resourceId: 'created-1' }))
      const failingFollowUp = jest.fn(() => {
        attempts += 1
        if (attempts === 1) throw new Error('Follow-up failed')
        return '/backend/created-1'
      })

      const view = renderWithProviders(
        <CrudForm
          title="Create"
          fields={[{ id: 'name', label: 'Name', type: 'text' }]}
          initialValues={{ name: 'New' }}
          onSubmit={onSubmit}
          {...(mode === 'postSave'
            ? { onSubmitSuccess: async () => { failingFollowUp() } }
            : { successRedirect: () => failingFollowUp() })}
        />,
      )

      await submitForm(view.container)

      expect(onSubmit).toHaveBeenCalledTimes(1)
      expect(saveErrorListener).not.toHaveBeenCalled()
      expect(view.container.textContent).toContain('Follow-up failed')
      expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Follow-up failed'), 'warning')

      // Retrying via Retry button (or re-submitting with no new edits) must NOT re-call onSubmit
      const retryButton = view.getByRole('button', { name: 'Retry' })
      await act(async () => {
        fireEvent.click(retryButton)
      })

      await waitFor(() => {
        expect(failingFollowUp).toHaveBeenCalledTimes(2)
      })
      expect(onSubmit).toHaveBeenCalledTimes(1)
      if (mode === 'redirect') {
        expect(pushMock).toHaveBeenCalledWith('/backend/created-1')
      }

      window.removeEventListener('om:crud-save-error', saveErrorListener)
      view.unmount()
    }
  })

  it('UI-01 / UMES: save-lifecycle context.setFormValue in onAfterSave does not suppress successRedirect', async () => {
    pushMock.mockClear()
    const onDirtyChange = jest.fn()
    triggerEventMock.mockImplementation(async (event: string, data: unknown, context?: { setFormValue?: (id: string, value: unknown) => void; resourceId?: string }) => {
      if (event === 'onAfterSave' && typeof context?.setFormValue === 'function') {
        context.setFormValue('_example', { priority: 'critical', priorityId: 'prio-1', priorityUpdatedAt: '2026-12-15T00:00:00.000Z' })
      }
      return { ok: true, data }
    })

    const view = renderWithProviders(
      <CrudForm
        title="Create Person"
        injectionSpotId="crud-form:customers.person"
        fields={[{ id: 'name', label: 'Name', type: 'text' }]}
        initialValues={{ name: '' }}
        onDirtyChange={onDirtyChange}
        onSubmit={async () => ({ resourceId: 'person-42' })}
        successRedirect={(_values, result) => `/backend/customers/people-v2/${result?.resourceId ?? ''}`}
      />,
    )

    fireEvent.change(view.getByRole('textbox'), { target: { value: 'Ada Lovelace' } })
    await submitForm(view.container)

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith('/backend/customers/people-v2/person-42')
    })
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    view.unmount()
  })
})
