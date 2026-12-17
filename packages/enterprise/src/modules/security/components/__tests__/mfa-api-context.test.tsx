/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import {
  DEFAULT_MFA_API_BASE,
  MfaApiBaseProvider,
  buildMfaApiPath,
  useMfaApiBase,
} from '../mfa-api-context'
import MfaChallengePanel from '../MfaChallengePanel'
import GenericProviderSetup from '../GenericProviderSetup'
import { useMfaStatus } from '../hooks/useMfaStatus'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

type StubChallengeProps = {
  onVerify: (payload: Record<string, unknown>) => Promise<void>
  onPrepare: () => Promise<unknown>
}

jest.mock('../mfa-ui-registry', () => ({
  useProviderChallengeComponent: () => function StubChallenge({ onVerify, onPrepare }: StubChallengeProps) {
    return (
      <div>
        <button type="button" onClick={() => { void onPrepare() }}>stub-prepare</button>
        <button type="button" onClick={() => { void onVerify({ code: '123456' }) }}>stub-verify</button>
      </div>
    )
  },
}))

const PORTAL_BASE = '/api/security/portal/mfa'
const totpMethod = { type: 'totp', label: 'Authenticator app', icon: 'Smartphone' }

function withProviders(ui: React.ReactElement, base?: string) {
  const content = base ? <MfaApiBaseProvider base={base}>{ui}</MfaApiBaseProvider> : ui
  return <I18nProvider locale="en" dict={{}}>{content}</I18nProvider>
}

function requestedUrls(mock: jest.Mock): string[] {
  return mock.mock.calls.map((call) => call[0] as string)
}

beforeEach(() => {
  mockApiCall.mockReset()
  mockReadApiResultOrThrow.mockReset()
  mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { methods: [], providers: [] } })
})

describe('mfa-api-context', () => {
  it('defaults to the backoffice MFA API base', () => {
    const { result } = renderHook(() => useMfaApiBase())
    expect(result.current).toBe('/api/security/mfa')
    expect(DEFAULT_MFA_API_BASE).toBe('/api/security/mfa')
  })

  it('exposes the base supplied by MfaApiBaseProvider', () => {
    const { result } = renderHook(() => useMfaApiBase(), {
      wrapper: ({ children }) => <MfaApiBaseProvider base={PORTAL_BASE}>{children}</MfaApiBaseProvider>,
    })
    expect(result.current).toBe(PORTAL_BASE)
  })

  it('builds paths with encoded parameters', () => {
    expect(buildMfaApiPath('/api/security/mfa', 'verify')).toBe('/api/security/mfa/verify')
    expect(buildMfaApiPath(PORTAL_BASE, 'provider', 'custom type')).toBe(`${PORTAL_BASE}/provider/custom%20type`)
    expect(buildMfaApiPath(PORTAL_BASE, 'recovery-codes/regenerate')).toBe(`${PORTAL_BASE}/recovery-codes/regenerate`)
  })
})

describe('MfaChallengePanel API base', () => {
  it('posts prepare and verify to the backoffice routes by default', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, redirect: '' })
    const onVerified = jest.fn()
    render(withProviders(
      <MfaChallengePanel challengeId="challenge-1" availableMethods={[totpMethod]} onBack={() => {}} onVerified={onVerified} />,
    ))

    fireEvent.click(screen.getByText('stub-prepare'))
    fireEvent.click(screen.getByText('stub-verify'))

    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1))
    expect(requestedUrls(mockReadApiResultOrThrow)).toEqual(['/api/security/mfa/prepare', '/api/security/mfa/verify'])
    expect(JSON.parse(mockReadApiResultOrThrow.mock.calls[1][1].body)).toEqual({
      challengeId: 'challenge-1',
      methodType: 'totp',
      payload: { code: '123456' },
    })
  })

  it('targets the portal routes and hands the result to onVerified inside the provider', async () => {
    const verifiedResult = { ok: true, redirect: '/acme/portal/dashboard', resolvedFeatures: [] }
    mockReadApiResultOrThrow.mockResolvedValue(verifiedResult)
    const onVerified = jest.fn()
    render(withProviders(
      <MfaChallengePanel challengeId="challenge-2" availableMethods={[totpMethod]} onBack={() => {}} onVerified={onVerified} />,
      PORTAL_BASE,
    ))

    fireEvent.click(screen.getByText('stub-prepare'))
    fireEvent.click(screen.getByText('stub-verify'))

    await waitFor(() => expect(onVerified).toHaveBeenCalledWith(verifiedResult))
    expect(requestedUrls(mockReadApiResultOrThrow)).toEqual([`${PORTAL_BASE}/prepare`, `${PORTAL_BASE}/verify`])
  })

  it('posts recovery codes to the portal recovery route', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, redirect: '/acme/portal/dashboard' })
    const onVerified = jest.fn()
    render(withProviders(
      <MfaChallengePanel challengeId="challenge-3" availableMethods={[]} onBack={() => {}} onVerified={onVerified} />,
      PORTAL_BASE,
    ))

    fireEvent.click(screen.getByText('stub-verify'))

    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1))
    expect(requestedUrls(mockReadApiResultOrThrow)).toEqual([`${PORTAL_BASE}/recovery`])
  })

  it('hides the recovery-code option when allowRecoveryCode is false', () => {
    render(withProviders(
      <MfaChallengePanel challengeId="challenge-4" availableMethods={[]} onBack={() => {}} allowRecoveryCode={false} />,
      PORTAL_BASE,
    ))

    expect(screen.queryByText('stub-verify')).not.toBeInTheDocument()
    expect(screen.getByText('No MFA methods are currently available for this account.')).toBeInTheDocument()
  })
})

describe('useMfaStatus API base', () => {
  it('loads methods and providers from the backoffice routes by default', async () => {
    const { result } = renderHook(() => useMfaStatus(), {
      wrapper: ({ children }) => <I18nProvider locale="en" dict={{}}>{children}</I18nProvider>,
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(requestedUrls(mockApiCall)).toEqual(['/api/security/mfa/methods', '/api/security/mfa/providers'])
  })

  it('targets the portal routes inside the provider', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, recoveryCodes: ['AAAAA11111'] })
    const { result } = renderHook(() => useMfaStatus(), {
      wrapper: ({ children }) => (
        <I18nProvider locale="en" dict={{}}>
          <MfaApiBaseProvider base={PORTAL_BASE}>{children}</MfaApiBaseProvider>
        </I18nProvider>
      ),
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(requestedUrls(mockApiCall)).toEqual([`${PORTAL_BASE}/methods`, `${PORTAL_BASE}/providers`])

    const reauth = { reauth: { currentPassword: 'secret' } }
    await act(async () => {
      await result.current.removeMethod('method-1', reauth)
      await result.current.regenerateRecoveryCodes(reauth)
    })

    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe(`${PORTAL_BASE}/methods/method-1`)
    expect(mockReadApiResultOrThrow.mock.calls[0][1]).toMatchObject({ method: 'DELETE', body: JSON.stringify(reauth) })
    expect(mockReadApiResultOrThrow.mock.calls[1][0]).toBe(`${PORTAL_BASE}/recovery-codes/regenerate`)
    expect(mockReadApiResultOrThrow.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify(reauth) })
  })

  it('keeps the backoffice remove request without a body', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true })
    const { result } = renderHook(() => useMfaStatus(), {
      wrapper: ({ children }) => <I18nProvider locale="en" dict={{}}>{children}</I18nProvider>,
    })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.removeMethod('method-1')
    })

    expect(mockReadApiResultOrThrow).toHaveBeenCalledWith('/api/security/mfa/methods/method-1', { method: 'DELETE' })
  })
})

describe('GenericProviderSetup API base', () => {
  it('starts setup against the backoffice provider route by default', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ setupId: 'setup-1' })
    render(withProviders(<GenericProviderSetup providerType="custom" providerLabel="Custom" />))

    fireEvent.click(screen.getByText('Start setup'))

    await waitFor(() => expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1))
    expect(requestedUrls(mockReadApiResultOrThrow)).toEqual(['/api/security/mfa/provider/custom'])
  })

  it('starts setup against the portal provider route inside the provider', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({ setupId: 'setup-1' })
    render(withProviders(<GenericProviderSetup providerType="custom" providerLabel="Custom" />, PORTAL_BASE))

    fireEvent.click(screen.getByText('Start setup'))

    await waitFor(() => expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(1))
    expect(requestedUrls(mockReadApiResultOrThrow)).toEqual([`${PORTAL_BASE}/provider/custom`])
  })
})
