/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import PortalMfaChallengePage from '../PortalMfaChallengePage'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockNavigate = jest.fn()
const mockReplace = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

jest.mock('@open-mercato/shared/lib/navigation/pageReload', () => ({
  navigateWithPageReload: (path: string) => mockNavigate(path),
  replaceWithPageReload: (path: string) => mockReplace(path),
}))

jest.mock('@simplewebauthn/browser', () => ({
  startRegistration: jest.fn(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, className }: { children: React.ReactNode; href: string; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}))

type StubChallengeProps = {
  onVerify: (payload: Record<string, unknown>) => Promise<void>
}

jest.mock('../../mfa-ui-registry', () => ({
  useProviderChallengeComponent: () => function StubChallenge({ onVerify }: StubChallengeProps) {
    return (
      <form onSubmit={(event) => { event.preventDefault(); void onVerify({ code: '123456' }) }}>
        <button type="submit">stub-verify</button>
      </form>
    )
  },
}))

function httpError(status: number, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`failed ${status}`), { status, ...extra })
}

function renderPage() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <PortalMfaChallengePage orgSlug="acme" />
    </I18nProvider>,
  )
}

const challengeResponse = {
  challengeId: 'challenge-1',
  step: 'challenge',
  flow: 'password',
  availableMethods: [{ type: 'totp', label: 'Authenticator app', icon: 'Smartphone' }],
  allowRecoveryCode: true,
}

beforeEach(() => {
  mockApiCall.mockReset()
  mockReadApiResultOrThrow.mockReset()
  mockNavigate.mockReset()
  mockReplace.mockReset()
})

describe('PortalMfaChallengePage', () => {
  it('verifies against the portal API and reloads into the returned redirect', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: challengeResponse })
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, redirect: '/acme/portal/orders' })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'stub-verify' }))

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/acme/portal/orders'))
    expect(mockApiCall).toHaveBeenCalledWith('/api/security/portal/mfa/challenge', { cache: 'no-store' })
    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe('/api/security/portal/mfa/verify')
  })

  it('falls back to the dashboard when the redirect is not a safe relative path', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: challengeResponse })
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, redirect: '//evil.example/steal' })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'stub-verify' }))

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/acme/portal/dashboard'))
  })

  it('shows the expired state with a link back to sign in when the challenge is gone', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 410, result: { ok: false } })

    renderPage()

    expect(await screen.findByText('Your sign-in expired')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/acme/portal/login')
  })

  it('switches to the expired state when verification returns 410', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: challengeResponse })
    mockReadApiResultOrThrow.mockRejectedValue(httpError(410, { attemptsRemaining: 0 }))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'stub-verify' }))

    expect(await screen.findByText('Your sign-in expired')).toBeInTheDocument()
    expect(mockReplace).not.toHaveBeenCalled()
  })

  it('shows attempts remaining after a wrong code', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: challengeResponse })
    mockReadApiResultOrThrow.mockRejectedValue(httpError(401, { attemptsRemaining: 3 }))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'stub-verify' }))

    expect(await screen.findByText('That code did not work. Attempts remaining: 3.')).toBeInTheDocument()
  })

  it('forwards an enrolment-step pending sign-in to the setup page', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { ...challengeResponse, step: 'enroll' } })

    renderPage()

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/acme/portal/mfa/setup'))
  })

  it('returns to sign in on Escape', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: challengeResponse })

    renderPage()
    await screen.findByRole('button', { name: 'stub-verify' })
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(mockNavigate).toHaveBeenCalledWith('/acme/portal/login')
  })

  it('submits the challenge form on Cmd/Ctrl+Enter', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: challengeResponse })
    mockReadApiResultOrThrow.mockResolvedValue({ ok: true, redirect: '/acme/portal/dashboard' })

    renderPage()
    await screen.findByRole('button', { name: 'stub-verify' })
    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/acme/portal/dashboard'))
  })
})
