/**
 * @jest-environment jsdom
 */

import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { LoginFormWidgetContext } from '@open-mercato/core/modules/auth/frontend/login-injection'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import SsoLoginWidget from '../widget.client'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const apiCallMock = apiCall as jest.Mock

function makeContext(overrides: Partial<LoginFormWidgetContext> = {}): LoginFormWidgetContext {
  return {
    email: '',
    tenantId: null,
    searchParams: new URLSearchParams(),
    setAuthOverride: jest.fn(),
    setAuthOverridePending: jest.fn(),
    setError: jest.fn(),
    ...overrides,
  }
}

describe('SsoLoginWidget separate local and SSO sign-in actions (SSO-D4)', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('offers an independent SSO button without calling setAuthOverride or hiding local password controls', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        hasSso: true,
        configId: 'cfg-1',
        protocol: 'oidc',
        initiationToken: 'signed-handoff-token',
      },
    })

    const ctx = makeContext({ email: 'alice@northwind.example', tenantId: 'tenant-1' })
    renderWithProviders(<SsoLoginWidget context={ctx} data={{}} onDataChange={jest.fn()} />)

    act(() => {
      jest.advanceTimersByTime(350)
    })

    const button = await screen.findByTestId('sso-login-continue-button')
    expect(button.textContent).toBe('Continue with SSO')
    expect(ctx.setAuthOverride).not.toHaveBeenCalled()
    expect(ctx.setAuthOverridePending).not.toHaveBeenCalled()
    expect(apiCallMock).toHaveBeenCalledWith(
      '/api/sso/hrd',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'alice@northwind.example', tenantId: 'tenant-1' }),
      }),
    )
  })

  it('immediately clears a stale SSO action when email or tenant changes and discards late HRD responses', async () => {
    let resolveFirst!: (value: unknown) => void
    apiCallMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { hasSso: false },
    })

    const ctx1 = makeContext({ email: 'alice@northwind.example', tenantId: 'tenant-1' })
    const { rerender } = renderWithProviders(
      <SsoLoginWidget context={ctx1} data={{}} onDataChange={jest.fn()} />,
    )

    act(() => {
      jest.advanceTimersByTime(350)
    })

    // User switches email before first HRD resolves
    const ctx2 = makeContext({ email: 'bob@other.example', tenantId: 'tenant-1' })
    rerender(<SsoLoginWidget context={ctx2} data={{}} onDataChange={jest.fn()} />)

    act(() => {
      jest.advanceTimersByTime(350)
    })

    // First response arrives late with hasSso: true — MUST be ignored
    await act(async () => {
      resolveFirst({
        ok: true,
        status: 200,
        result: {
          hasSso: true,
          configId: 'stale-cfg',
          initiationToken: 'stale-token',
        },
      })
    })

    await waitFor(() => {
      expect(screen.queryByTestId('sso-login-continue-button')).toBeNull()
    })
  })

  it('clears an already displayed SSO button immediately when tenant selection changes', async () => {
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: {
        hasSso: true,
        configId: 'cfg-1',
        initiationToken: 'token-1',
      },
    })
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { hasSso: false },
    })

    const ctx1 = makeContext({ email: 'alice@northwind.example', tenantId: 'tenant-1' })
    const { rerender } = renderWithProviders(
      <SsoLoginWidget context={ctx1} data={{}} onDataChange={jest.fn()} />,
    )

    act(() => {
      jest.advanceTimersByTime(350)
    })
    expect(await screen.findByTestId('sso-login-continue-button')).toBeTruthy()

    const ctx2 = makeContext({ email: 'alice@northwind.example', tenantId: 'tenant-2' })
    rerender(<SsoLoginWidget context={ctx2} data={{}} onDataChange={jest.fn()} />)

    // Cleared immediately without waiting for debounce
    expect(screen.queryByTestId('sso-login-continue-button')).toBeNull()
  })

  it('surfaces SSO callback errors from URL searchParams via context.setError', () => {
    const ctx = makeContext({ searchParams: new URLSearchParams('error=sso_failed') })
    renderWithProviders(<SsoLoginWidget context={ctx} data={{}} onDataChange={jest.fn()} />)
    expect(ctx.setError).toHaveBeenCalledWith('SSO login failed. Please try again.')
  })
})
