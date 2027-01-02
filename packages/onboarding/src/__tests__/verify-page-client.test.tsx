/** @jest-environment jsdom */

import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import VerifyPageClient from '../modules/onboarding/frontend/onboarding/verify/VerifyPageClient'

jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ priority: _priority, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) => (
    <img {...props} alt={props.alt ?? ''} />
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useT: () => (key: string) => key,
}))

describe('VerifyPageClient rendering and accessibility', () => {
  it('renders verified email read-only, prefilled profile fields, and password inputs with accessible requirements', () => {
    const parser = new DOMParser()
    const html = renderToStaticMarkup(
      <VerifyPageClient
        onboardingEnabled={true}
        status="pending"
        token={'a'.repeat(64)}
        email="owner@example.com"
        initialFirstName="Stranger"
        initialLastName="First"
        initialOrganizationName="Stranger Org"
      />,
    )
    const doc = parser.parseFromString(html, 'text/html')

    const verifiedEmail = doc.getElementById('verifiedEmail') as HTMLInputElement | null
    expect(verifiedEmail?.value).toBe('owner@example.com')
    expect(verifiedEmail?.hasAttribute('readonly')).toBe(true)

    expect((doc.getElementById('firstName') as HTMLInputElement | null)?.value).toBe('Stranger')
    expect((doc.getElementById('lastName') as HTMLInputElement | null)?.value).toBe('First')
    expect((doc.getElementById('organizationName') as HTMLInputElement | null)?.value).toBe('Stranger Org')

    const passwordInput = doc.getElementById('password') as HTMLInputElement | null
    const confirmPasswordInput = doc.getElementById('confirmPassword') as HTMLInputElement | null
    expect(passwordInput?.getAttribute('autocomplete')).toBe('new-password')
    expect(confirmPasswordInput?.getAttribute('autocomplete')).toBe('new-password')
    expect(passwordInput?.getAttribute('aria-describedby')).toContain('password-requirements')
    expect(doc.getElementById('password-requirements')).not.toBeNull()
  })

  it('offers an explicit retry without a password form during setup', () => {
    const html = renderToStaticMarkup(
      <VerifyPageClient onboardingEnabled={true} status="processing" token="token+value" />,
    )
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const retry = doc.querySelector('[data-onboarding-verify-state="processing"] a')
    expect(retry?.getAttribute('href')).toBe('/api/onboarding/onboarding/verify?token=token%2Bvalue')
    expect(retry?.getAttribute('rel')).toBe('noreferrer')
    expect(doc.querySelector('form')).toBeNull()
  })

  it('renders the invalid-link state without password inputs', () => {
    const parser = new DOMParser()
    const html = renderToStaticMarkup(
      <VerifyPageClient onboardingEnabled={true} status="invalid" />,
    )
    const doc = parser.parseFromString(html, 'text/html')
    expect(doc.querySelector('[data-onboarding-verify-state="invalid"]')).not.toBeNull()
    expect(doc.getElementById('password')).toBeNull()
    expect(doc.querySelector('a[href="/onboarding"]')).not.toBeNull()
  })
})
