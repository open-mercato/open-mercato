/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import PortalMfaGraceNoticeWidget from '../widget.client'
import { injectionTable } from '../../../injection-table'

const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@simplewebauthn/browser', () => ({
  startRegistration: jest.fn(),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

function renderWidget() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <PortalMfaGraceNoticeWidget context={{ orgSlug: 'acme' }} />
    </I18nProvider>,
  )
}

function statusResult(result: Record<string, unknown>) {
  return { ok: true, status: 200, result }
}

beforeEach(() => {
  mockApiCall.mockReset()
})

describe('portal MFA grace notice widget', () => {
  it('is injected before the portal dashboard content', () => {
    expect(injectionTable['portal:dashboard:before']).toEqual([
      { widgetId: 'security.injection.portal-mfa-grace-notice', priority: 100 },
    ])
  })

  it('renders the warning with a link to the Security page inside the grace window', async () => {
    mockApiCall.mockResolvedValue(statusResult({ enrolled: false, enforced: true, deadline: '2999-12-01T00:00:00.000Z', compliant: false, canManage: true }))

    renderWidget()

    expect(await screen.findByTestId('portal-mfa-grace-notice')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Set up now' })).toHaveAttribute('href', '/acme/portal/security')
    expect(mockApiCall).toHaveBeenCalledWith('/api/security/portal/mfa/status')
  })

  it('renders the warning when enrolled only in a disallowed method inside the grace window', async () => {
    mockApiCall.mockResolvedValue(statusResult({ enrolled: true, enforced: true, deadline: '2999-12-01T00:00:00.000Z', compliant: false, canManage: true }))

    renderWidget()

    expect(await screen.findByTestId('portal-mfa-grace-notice')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Set up now' })).toHaveAttribute('href', '/acme/portal/security')
  })

  it('links to /portal/mfa/setup when the customer lacks portal.security.mfa.manage', async () => {
    mockApiCall.mockResolvedValue(statusResult({ enrolled: false, enforced: true, deadline: '2999-12-01T00:00:00.000Z', compliant: false, canManage: false }))

    renderWidget()

    expect(await screen.findByTestId('portal-mfa-grace-notice')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Set up now' })).toHaveAttribute('href', '/acme/portal/mfa/setup')
  })

  it.each([
    ['already enrolled', { enrolled: true, enforced: true, deadline: '2999-12-01T00:00:00.000Z', compliant: true }],
    ['not enforced', { enrolled: false, enforced: false, deadline: null, compliant: true }],
    ['deadline passed', { enrolled: false, enforced: true, deadline: '2000-01-01T00:00:00.000Z', compliant: false }],
    ['no deadline', { enrolled: false, enforced: true, deadline: null, compliant: false }],
  ])('renders nothing when %s', async (_label, status) => {
    mockApiCall.mockResolvedValue(statusResult(status))

    const { container } = renderWidget()

    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
  })

  it('renders nothing when the status route is unavailable', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 404, result: { error: 'Portal MFA is not available.' } })

    const { container } = renderWidget()

    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
