/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrandingEditor } from '../components/BrandingEditor'

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

const mockRefresh = jest.fn()
const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockSurfaceRecordConflict = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: mockRefresh,
    push: jest.fn(),
    replace: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, vars?: Record<string, string>) => {
    let text = fallback ?? _key
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replace(`{${k}}`, v)
      }
    }
    return text
  },
  useOptionalLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: async (_headers: unknown, fn: () => Promise<unknown>) => fn(),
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

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    formId,
    groups,
    initialValues,
    onSubmit,
    onDirtyChange,
    readOnly,
  }: {
    formId?: string
    groups?: Array<{
      id: string
      title?: string
      fields?: Array<{ id: string; label?: string; placeholder?: string }>
      component?: (ctx: {
        values: Record<string, unknown>
        setValue: (id: string, value: unknown) => void
        errors: Record<string, string>
      }) => React.ReactNode
    }>
    initialValues?: Record<string, unknown>
    onSubmit?: (values: Record<string, unknown>) => Promise<void>
    onDirtyChange?: (dirty: boolean) => void
    readOnly?: boolean
  }) => {
    const [values, setValues] = React.useState<Record<string, unknown>>(initialValues ?? {})
    const setValue = React.useCallback(
      (id: string, value: unknown) => {
        setValues((prev) => ({ ...prev, [id]: value }))
        onDirtyChange?.(true)
      },
      [onDirtyChange],
    )
    return (
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault()
          void onSubmit?.(values)
        }}
      >
        {(groups ?? []).map((group) => (
          <section key={group.id}>
            {group.title ? <h2>{group.title}</h2> : null}
            {(group.fields ?? []).map((field) => (
              <div key={field.id}>
                <label htmlFor={`field-${field.id}`}>{field.label}</label>
                <input
                  id={`field-${field.id}`}
                  disabled={readOnly}
                  placeholder={field.placeholder}
                  value={typeof values[field.id] === 'string' ? (values[field.id] as string) : ''}
                  onChange={(e) => setValue(field.id, e.target.value)}
                />
              </div>
            ))}
            {group.component ? group.component({ values, setValue, errors: {} }) : null}
          </section>
        ))}
      </form>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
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
  })

  it('shows empty state, updates live preview before save, and disables Save on contrast failure', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { profile: null, defaults: { productName: 'Open Mercato' } },
    })

    render(<BrandingEditor canManage />)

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

    render(<BrandingEditor canManage={false} />)

    await waitFor(() => {
      expect(screen.getByText('You have view-only access to tenant branding settings.')).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: 'Save branding' })).toBeNull()
    expect(screen.getByText('No dark logo — check legibility in the Dark preview.')).toBeTruthy()
  })

  it('submits PUT on save, surfaces 409 conflicts, and confirms DELETE on reset', async () => {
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

    mockApiCall
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: { profile: existingProfile, defaults: { productName: 'Open Mercato' } },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        result: { code: 'optimistic_lock_conflict', error: 'Conflict' },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        result: { ok: true },
      })

    render(<BrandingEditor canManage />)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save branding' })).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save branding' }))
    await waitFor(() => {
      expect(mockSurfaceRecordConflict).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }))
    const dialog = await screen.findByRole('alertdialog')
    const confirmBtn = dialog.querySelector('button')!
    fireEvent.click(confirmBtn)

    await waitFor(() => {
      expect(mockApiCall).toHaveBeenCalledWith('/api/branding_profiles/profile', { method: 'DELETE' })
      expect(mockFlash).toHaveBeenCalledWith('Tenant branding reset to platform defaults.', 'success')
      expect(mockRefresh).toHaveBeenCalled()
    })
  })
})
