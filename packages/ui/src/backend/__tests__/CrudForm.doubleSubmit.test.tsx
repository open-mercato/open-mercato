/** @jest-environment jsdom */
jest.setTimeout(15000)

const mockPush = jest.fn()
const triggerInjectionEventMock = jest.fn(async (_eventName?: string) => ({ ok: true }))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../injection/InjectionSpot', () => ({
  __esModule: true,
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: triggerInjectionEventMock }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField } from '../CrudForm'

describe('CrudForm double-submit protection (issue #1539)', () => {
  const fields: CrudField[] = [{ id: 'name', label: 'Name', type: 'text' }]

  beforeEach(() => {
    mockPush.mockReset()
    triggerInjectionEventMock.mockReset().mockResolvedValue({ ok: true })
  })

  it('ignores rapid repeated submits while the first onSubmit is still running', async () => {
    let resolveSubmit: (() => void) | null = null
    const onSubmit = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSubmit = resolve
        }),
    )

    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'alpha' }}
        onSubmit={onSubmit}
      />,
    )

    const form = container.querySelector('form') as HTMLFormElement
    expect(form).not.toBeNull()

    await act(async () => {
      fireEvent.submit(form)
      fireEvent.submit(form)
      fireEvent.submit(form)
      fireEvent.submit(form)
      fireEvent.submit(form)
    })

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledTimes(1)
    })

    await act(async () => {
      resolveSubmit?.()
    })

    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('allows a fresh submit once the previous one settles', async () => {
    const onSubmit = jest.fn(() => Promise.resolve())

    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'alpha' }}
        onSubmit={onSubmit}
      />,
    )

    const form = container.querySelector('form') as HTMLFormElement

    await act(async () => {
      fireEvent.submit(form)
    })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))

    await act(async () => {
      fireEvent.submit(form)
    })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
  })

  it.each(['/created/123', () => '/created/123'])(
    'keeps the submit lock until an accepted redirect unmounts the form (%s)',
    async (successRedirect) => {
      const onSubmit = jest.fn(() => Promise.resolve())
      const { container } = renderWithProviders(
        <CrudForm fields={fields} initialValues={{ name: 'alpha' }} onSubmit={onSubmit} successRedirect={successRedirect} />,
      )
      const form = container.querySelector('form')!
      await act(async () => { fireEvent.submit(form) })
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/created/123'))
      await act(async () => { fireEvent.submit(form) })
      expect(onSubmit).toHaveBeenCalledTimes(1)
    },
  )

  it.each([undefined, '2026-12-17T10:00:00.000Z'])(
    'resolves a created record destination after after-save widgets finish (optimistic header: %s)',
    async (optimisticLockUpdatedAt) => {
      const successRedirect = jest.fn(() => '/created/123')
      const { container } = renderWithProviders(
        <CrudForm
          fields={fields}
          initialValues={{ name: 'alpha' }}
          onSubmit={() => ({ resourceId: '123' })}
          optimisticLockUpdatedAt={optimisticLockUpdatedAt}
          successRedirect={successRedirect}
          injectionSpotId="test:redirect"
        />,
      )
      await act(async () => { fireEvent.submit(container.querySelector('form')!) })
      expect(successRedirect).toHaveBeenCalledWith({ name: 'alpha' }, { resourceId: '123' })
      const afterSaveIndex = triggerInjectionEventMock.mock.calls.findIndex(([eventName]) => eventName === 'onAfterSave')
      expect(afterSaveIndex).toBeGreaterThanOrEqual(0)
      expect(triggerInjectionEventMock.mock.invocationCallOrder[afterSaveIndex])
        .toBeLessThan(successRedirect.mock.invocationCallOrder[0])
      expect(mockPush).toHaveBeenCalledWith('/created/123')
    },
  )

  it.each(['/created/123', () => '/created/123'])(
    'releases the submit lock when a widget denies navigation (%s)',
    async (successRedirect) => {
      triggerInjectionEventMock.mockImplementation(async (eventName) => ({ ok: eventName !== 'onBeforeNavigate' }))
      const onSubmit = jest.fn(() => Promise.resolve())
      const { container } = renderWithProviders(
        <CrudForm fields={fields} initialValues={{ name: 'alpha' }} onSubmit={onSubmit} successRedirect={successRedirect} injectionSpotId="test:redirect" />,
      )
      const form = container.querySelector('form')!
      await act(async () => { fireEvent.submit(form) })
      await act(async () => { fireEvent.submit(form) })
      expect(mockPush).not.toHaveBeenCalled()
      expect(onSubmit).toHaveBeenCalledTimes(2)
    },
  )

  it('allows another submit when the redirect resolver has no destination', async () => {
    const onSubmit = jest.fn(() => Promise.resolve())
    const { container } = renderWithProviders(
      <CrudForm fields={fields} initialValues={{ name: 'alpha' }} onSubmit={onSubmit} successRedirect={() => undefined} />,
    )
    const form = container.querySelector('form')!
    await act(async () => { fireEvent.submit(form) })
    await act(async () => { fireEvent.submit(form) })
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(mockPush).not.toHaveBeenCalled()
  })

  it('releases the submit lock after a failed save so it can be retried', async () => {
    const onSubmit = jest.fn<Promise<void>, []>()
      .mockRejectedValueOnce(new Error('[internal] save failed'))
      .mockResolvedValueOnce(undefined)
    const { container } = renderWithProviders(
      <CrudForm fields={fields} initialValues={{ name: 'alpha' }} onSubmit={onSubmit} successRedirect="/created/123" />,
    )
    const form = container.querySelector('form')!
    await act(async () => { fireEvent.submit(form) })
    expect(mockPush).not.toHaveBeenCalled()
    await act(async () => { fireEvent.submit(form) })
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(mockPush).toHaveBeenCalledWith('/created/123')
  })

})
