/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import widgetModule from '../widget'

type MockResponse = { ok: boolean; status: number; result: { items: unknown[] } | null }

let mockResponse: MockResponse = { ok: true, status: 200, result: { items: [] } }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => mockResponse),
}))

jest.mock('next/link', () => {
  const MockLink = ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>{children}</a>
  )
  MockLink.displayName = 'MockLink'
  return MockLink
})

const dict = {
  'security.signIns.profile.title': 'Recent sign-ins',
  'security.signIns.profile.empty': 'No recent sign-ins',
  'security.signIns.profile.unrecognised': 'Don’t recognise a sign-in?',
  'security.signIns.profile.changePassword': 'Change your password',
  'security.signIns.profile.reviewMfa': 'Review MFA',
  'security.signIns.result.success': 'Successful',
  'security.signIns.result.failure': 'Failed',
  'security.signIns.newDevice': 'New device',
  'security.signIns.reason.invalidPassword': 'Invalid password',
  'security.signIns.deviceLabel': '{browser} on {os}',
}

const signIn = {
  id: '11111111-1111-4111-8111-111111111111',
  occurredAt: '2026-12-16T08:00:00.000Z',
  result: 'success',
  reason: null,
  ipAddress: '203.0.113.7',
  userAgent: null,
  browserName: 'Firefox',
  browserMajor: '141',
  osName: 'Linux',
  deviceType: 'desktop',
  isNewDevice: false,
  mfaStatus: 'verified',
}

const Widget = widgetModule.Widget as React.ComponentType<{ context?: { openPasswordChange?: () => void } }>

function renderWidget(context?: { openPasswordChange?: () => void }) {
  return render(
    <I18nProvider locale="en" dict={dict}>
      <Widget context={context} />
    </I18nProvider>,
  )
}

describe('profile recent sign-ins widget', () => {
  it('states an empty history without offering follow-up actions', async () => {
    mockResponse = { ok: true, status: 200, result: { items: [] } }
    renderWidget({ openPasswordChange: jest.fn() })

    expect(await screen.findByText('No recent sign-ins')).toBeInTheDocument()
    expect(screen.queryByText('Don’t recognise a sign-in?')).not.toBeInTheDocument()
  })

  it('opens the password change from the follow-up line when the host allows it', async () => {
    mockResponse = { ok: true, status: 200, result: { items: [signIn] } }
    const openPasswordChange = jest.fn()
    renderWidget({ openPasswordChange })

    expect(await screen.findByText('Firefox 141 on Linux')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Change your password' }))

    expect(openPasswordChange).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('link', { name: 'Review MFA' })).toHaveAttribute('href', '/backend/profile/security/mfa')
  })

  it('names only failed sign-ins as failed and shows the address on every row', async () => {
    const failedSignIn = {
      ...signIn,
      id: '22222222-2222-4222-8222-222222222222',
      result: 'failure',
      reason: 'invalid_password',
      ipAddress: '198.51.100.9',
    }
    mockResponse = { ok: true, status: 200, result: { items: [signIn, failedSignIn] } }
    renderWidget({})

    const rows = await screen.findAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('Successful')).toHaveClass('sr-only')
    expect(within(rows[0]).getByText('203.0.113.7')).toBeInTheDocument()
    expect(within(rows[0]).queryByText('New device')).not.toBeInTheDocument()
    expect(within(rows[1]).getByText('Failed')).not.toHaveClass('sr-only')
    expect(within(rows[1]).getByText('Invalid password')).toBeInTheDocument()
    expect(within(rows[1]).getByText('198.51.100.9')).toBeInTheDocument()
  })

  it('marks a sign-in from a device not seen before', async () => {
    mockResponse = { ok: true, status: 200, result: { items: [{ ...signIn, isNewDevice: true }] } }
    renderWidget({})

    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('New device')).toBeInTheDocument()
    expect(within(row).queryByText('Failed')).not.toBeInTheDocument()
  })

  it('leaves out the password action when the host does not provide one', async () => {
    mockResponse = { ok: true, status: 200, result: { items: [signIn] } }
    renderWidget({})

    expect(await screen.findByRole('link', { name: 'Review MFA' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change your password' })).not.toBeInTheDocument()
  })

  it('renders nothing when sign-in history is not available to the user', async () => {
    mockResponse = { ok: false, status: 403, result: null }
    const { container } = renderWidget({})

    await Promise.resolve()
    expect(container).toBeEmptyDOMElement()
  })
})
