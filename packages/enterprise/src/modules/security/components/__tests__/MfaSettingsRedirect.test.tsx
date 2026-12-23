/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import MfaSettingsRedirect from '../MfaSettingsRedirect'

type MockMethod = { id: string; type: string; label: string | null }
type MockStatus = {
  loading: boolean
  loadError: boolean
  methods: MockMethod[]
  providers: Array<{ type: string; label: string }>
}

const providers = [{ type: 'totp', label: 'Authenticator app' }]

let mockStatus: MockStatus = { loading: false, loadError: false, methods: [], providers }

jest.mock('../hooks/useMfaStatus', () => ({
  useMfaStatus: () => mockStatus,
}))

jest.mock('next/link', () => {
  const MockLink = ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>{children}</a>
  )
  MockLink.displayName = 'MockLink'
  return MockLink
})

function renderSection() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <MfaSettingsRedirect />
    </I18nProvider>,
  )
}

describe('MfaSettingsRedirect', () => {
  it('shows a not-set-up status and offers setup when no method is enabled', () => {
    mockStatus = { loading: false, loadError: false, methods: [], providers }
    renderSection()

    expect(screen.getByRole('heading', { name: 'Multi-factor authentication' })).toBeInTheDocument()
    expect(screen.getByText('Not set up')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Set up MFA' })
    expect(link).toHaveAttribute('href', '/backend/profile/security/mfa')
    expect(link).toHaveTextContent('Set up')
  })

  it('shows an enabled status with the method names and links to their settings', () => {
    mockStatus = {
      loading: false,
      loadError: false,
      methods: [
        { id: 'method-1', type: 'totp', label: null },
        { id: 'method-2', type: 'passkey', label: 'MacBook Touch ID' },
      ],
      providers,
    }
    renderSection()

    expect(screen.getByText('Enabled')).toBeInTheDocument()
    expect(screen.getByText('Authenticator app, MacBook Touch ID')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Manage MFA settings' })
    expect(link).toHaveAttribute('href', '/backend/profile/security/mfa')
    expect(link).toHaveTextContent('Manage')
  })

  it('keeps the link and claims nothing about the status when it cannot load', () => {
    mockStatus = { loading: false, loadError: true, methods: [], providers: [] }
    renderSection()

    expect(screen.getByRole('link', { name: 'Manage MFA settings' })).toBeInTheDocument()
    expect(screen.queryByText('Not set up')).not.toBeInTheDocument()
    expect(screen.queryByText('Enabled')).not.toBeInTheDocument()
  })

  it('claims no status while methods load and keeps the settings link', () => {
    mockStatus = { loading: true, loadError: false, methods: [], providers: [] }
    renderSection()

    expect(screen.getByRole('heading', { name: 'Multi-factor authentication' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Manage MFA settings' })).toBeInTheDocument()
    expect(screen.queryByText('Not set up')).not.toBeInTheDocument()
    expect(screen.queryByText('Enabled')).not.toBeInTheDocument()
  })
})
