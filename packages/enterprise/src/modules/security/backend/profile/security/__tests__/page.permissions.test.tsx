/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import SecurityProfilePage from '../page'

let mockGrantedFeatures: string[] | undefined

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: mockGrantedFeatures ? { grantedFeatures: mockGrantedFeatures } : null }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({ InjectionSpot: () => null }))
jest.mock('../../../../components/PasswordChangeDialog', () => ({
  __esModule: true,
  default: ({ open }: { open: boolean }) => (open ? <div role="dialog" aria-label="Change password" /> : null),
}))
jest.mock('../../../../components/MfaSettingsRedirect', () => ({
  __esModule: true,
  default: () => <li><a href="/backend/profile/security/mfa">MFA settings</a></li>,
}))

describe('SecurityProfilePage password controls', () => {
  it('withholds password controls before permissions load and for view-only access', () => {
    mockGrantedFeatures = undefined
    const { rerender } = render(<SecurityProfilePage />)

    expect(screen.queryByRole('button', { name: 'Change password' })).toBeNull()
    mockGrantedFeatures = ['security.profile.view']
    rerender(<SecurityProfilePage />)

    expect(screen.queryByRole('button', { name: 'Change password' })).toBeNull()
    expect(screen.getByRole('link', { name: 'MFA settings' })).toBeTruthy()
  })

  it.each(['security.profile.password', 'security.*', '*'])('opens the password dialog on request with %s', (feature) => {
    mockGrantedFeatures = ['security.profile.view', feature]
    render(<SecurityProfilePage />)

    expect(screen.queryByRole('dialog', { name: 'Change password' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    expect(screen.getByRole('dialog', { name: 'Change password' })).toBeTruthy()
  })
})
