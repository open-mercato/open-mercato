/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { BrandingEditor } from '../components/BrandingEditor'

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const originalResponse = Object.getOwnPropertyDescriptor(globalThis, 'Response')
beforeAll(() => {
  if (!originalResponse) Object.defineProperty(globalThis, 'Response', { value: class Response {}, configurable: true })
})
afterAll(() => {
  if (!originalResponse) Reflect.deleteProperty(globalThis, 'Response')
})

const mockRefresh = jest.fn()
const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockSurfaceRecordConflict = jest.fn()
const mockTriggerEvent = jest.fn()
const mockScopedHeaders = jest.fn()

const existingProfile = {
  id: 'p1',
  productName: 'Acme',
  primaryColor: '#0C71C6',
  accentColor: null,
  logoLight: null,
  logoDark: null,
  applyToLogin: true,
  applyToPortal: true,
  style: null,
  updatedAt: '2026-12-10T10:00:00.000Z',
}

function apiResult(status: number, result: Record<string, unknown>) {
  return {
    ok: status < 400,
    status,
    result,
    response: { status, text: async () => JSON.stringify(result) },
  }
}

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/branding',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({
    refresh: mockRefresh,
    push: jest.fn(),
    replace: jest.fn(),
  }),
}))

jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: async (headers: unknown, run: () => Promise<unknown>) => {
    mockScopedHeaders(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerEvent }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: async () => true, ConfirmDialogElement: null }),
  ConfirmDialog: ({
    open,
    title,
    confirmText,
    onConfirm,
  }: {
    open?: boolean
    title?: string
    confirmText?: string
    onConfirm: () => void
  }) =>
    open ? (
      <div role="alertdialog" aria-label={title}>
        <span>{title}</span>
        <button type="button" onClick={() => void onConfirm()}>
          {confirmText}
        </button>
      </div>
    ) : null,
}))

describe('BrandingEditor', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockTriggerEvent.mockImplementation(async (_event: string, data: unknown) => ({ ok: true, data }))
  })

  it('shows empty state, updates live preview before save, and disables Save on contrast failure', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { profile: null, defaults: { productName: 'Open Mercato' } },
    })

    renderWithProviders(<BrandingEditor canManage />)

    await waitFor(() => {
      expect(screen.getByText('Not customised yet')).toBeTruthy()
    })

    const primaryInput = screen.getByLabelText('Primary color', { selector: 'input[type="text"]' })
    fireEvent.change(primaryInput, { target: { value: '#FFE600' } })

    await waitFor(() => {
      const frame = screen.getByTestId('branding-preview-frame')
      expect(frame.style.getPropertyValue('--primary')).toBe('#FFE600')
    })

    const fgInput = screen.getByLabelText('Foreground text', { selector: 'input[type="text"]' })
    fireEvent.change(fgInput, { target: { value: '#FFFFFF' } })

    await waitFor(() => {
      expect(screen.getAllByText('Fail').length).toBeGreaterThan(0)
      const saveButton = screen.getByRole('button', { name: 'Save branding' }) as HTMLButtonElement
      expect(saveButton.disabled).toBe(true)
    })
  })

  it('shows an actionable failure when an accent contrast just misses the minimum', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { profile: null, defaults: { productName: 'Open Mercato' } },
    })
    renderWithProviders(<BrandingEditor canManage />)
    const accent = await screen.findByLabelText('Accent color', { selector: 'input[type="text"]' })
    fireEvent.change(accent, { target: { value: '#767776' } })
    const foreground = await screen.findByLabelText('Foreground text', { selector: 'input[type="text"]' })
    fireEvent.change(foreground, { target: { value: '#FFFFFF' } })
    const failingRow = await screen.findByRole('row', { name: /accent-text.*4\.49:1.*Fail/ })
    expect(within(failingRow).getByText(/or adjust the color/)).toBeTruthy()
    const saveButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Save branding' })
    expect(saveButton.disabled).toBe(true)
    fireEvent.change(accent, { target: { value: '#767775' } })
    await waitFor(() => expect(saveButton.disabled).toBe(false))
  })

  it('renders read-only view when canManage is false', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        profile: {
          id: 'p1',
          productName: 'Acme',
          primaryColor: '#0C71C6',
          accentColor: null,
          logoLight: { url: '/api/branding_profiles/logo/11111111-1111-4111-8111-111111111111/light?v=abc', bytes: 1024, mimeType: 'image/png' },
          logoDark: null,
          applyToLogin: true,
          applyToPortal: true,
          style: null,
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
        defaults: { productName: 'Open Mercato' },
      },
    })

    renderWithProviders(<BrandingEditor canManage={false} />)

    await waitFor(() => {
      expect(screen.getByText('You have view-only access to tenant branding settings.')).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: 'Save branding' })).toBeNull()
    expect(screen.getByText('No dark logo — check legibility in the Dark preview.')).toBeTruthy()
  })

  it.each([
    [409, {
      code: 'optimistic_lock_conflict',
      error: 'Conflict',
      currentUpdatedAt: '2026-12-10T11:00:00.000Z',
      expectedUpdatedAt: existingProfile.updatedAt,
    }],
    [422, { error: 'Nieprawidłowy profil marki.', fieldErrors: { logoLight: 'Nieprawidłowy obraz logo.' } }],
  ])('keeps unsaved changes and skips after-save hooks when PUT returns %s', async (status, error) => {
    mockApiCall
      .mockResolvedValueOnce(apiResult(200, { profile: existingProfile }))
      .mockResolvedValueOnce(apiResult(status, error))

    renderWithProviders(<BrandingEditor canManage />)

    const name = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Product name' })
    fireEvent.change(name, { target: { value: 'Acme draft' } })
    await screen.findByText('Unsaved changes')
    fireEvent.click(screen.getByRole('button', { name: 'Save branding' }))

    await waitFor(() => {
      if (status === 409) {
        expect(mockSurfaceRecordConflict).toHaveBeenCalledWith(
          expect.objectContaining({ status: 409, code: 'optimistic_lock_conflict' }),
          expect.any(Function),
        )
      } else {
        expect(screen.getAllByText('Nieprawidłowy obraz logo.').length).toBeGreaterThan(0)
      }
    })
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/branding_profiles/profile',
      expect.objectContaining({ method: 'PUT' }),
      expect.any(Object),
    )
    expect(mockTriggerEvent.mock.calls.map(([event]) => event)).not.toContain('onAfterSave')
    expect(mockRefresh).not.toHaveBeenCalled()
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(name.value).toBe('Acme draft')
  })

  it('blocks DELETE when reset fails the client mutation guard', async () => {
    mockApiCall.mockResolvedValueOnce(apiResult(200, { profile: existingProfile }))
    mockTriggerEvent.mockImplementation(async (event: string, data: unknown) =>
      event === 'onBeforeSave' ? { ok: false, message: 'Reset blocked' } : { ok: true, data },
    )

    renderWithProviders(<BrandingEditor canManage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset to defaults' }))

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Reset blocked', 'error'))
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(mockTriggerEvent.mock.calls.map(([event]) => event)).not.toContain('onAfterSave')
  })

  it('passes guard and optimistic lock headers to DELETE and runs after-save on success', async () => {
    mockApiCall
      .mockResolvedValueOnce(apiResult(200, { profile: existingProfile }))
      .mockResolvedValueOnce(apiResult(200, { ok: true }))
    mockTriggerEvent.mockImplementation(async (event: string, data: unknown) => ({
      ok: true,
      data,
      ...(event === 'onBeforeSave' ? { requestHeaders: { 'x-test-reset-guard': 'approved' } } : {}),
    }))

    renderWithProviders(<BrandingEditor canManage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reset to defaults' }))

    await waitFor(() => {
      expect(mockFlash).toHaveBeenCalledWith('Tenant branding reset to platform defaults.', 'success')
    })
    expect(mockApiCall).toHaveBeenCalledWith('/api/branding_profiles/profile', {
      method: 'DELETE',
      headers: { 'x-test-reset-guard': 'approved' },
      body: undefined,
    }, expect.any(Object))
    expect(mockScopedHeaders).toHaveBeenCalledWith({ [OPTIMISTIC_LOCK_HEADER_NAME]: existingProfile.updatedAt })
    expect(mockTriggerEvent).toHaveBeenCalledWith('onAfterSave', {}, expect.objectContaining({
      operation: 'delete',
      resourceId: existingProfile.id,
      retryLastMutation: expect.any(Function),
    }))
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('shows translated load feedback when GET rejects', async () => {
    mockApiCall.mockRejectedValueOnce(new TypeError('Network unavailable'))
    const message = 'Nie udało się wczytać profilu marki.'
    renderWithProviders(<BrandingEditor canManage />, {
      locale: 'pl',
      dict: { 'branding_profiles.errors.loadFailed': message },
    })

    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save branding' })).toBeNull()
  })
})
