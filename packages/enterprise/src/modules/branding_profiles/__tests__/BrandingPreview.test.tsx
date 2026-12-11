/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { deriveBrandStyle } from '../lib/palette'
import { BrandingPreview } from '../components/BrandingPreview'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

describe('BrandingPreview', () => {
  const derived = deriveBrandStyle({
    primaryColor: '#0C71C6',
    accentColor: '#7C3AED',
  })

  it('scopes derived CSS variables to the preview container without mutating documentElement', () => {
    render(
      <BrandingPreview
        productName="Acme Commerce"
        lightLogoUrl="/api/branding_profiles/logo/11111111-1111-4111-8111-111111111111/light?v=abc"
        darkLogoUrl="/api/branding_profiles/logo/11111111-1111-4111-8111-111111111111/dark?v=def"
        style={derived.style}
      />,
    )

    const frame = screen.getByTestId('branding-preview-frame')
    expect(frame.getAttribute('data-preview-surface')).toBe('backend')
    expect(frame.getAttribute('data-preview-mode')).toBe('light')
    expect(frame.style.getPropertyValue('--primary')).toBe('#0C71C6')
    expect(document.documentElement.style.getPropertyValue('--primary')).toBe('')
    expect(screen.getByAltText('Acme Commerce logo').getAttribute('src')).toContain('/light?v=abc')
  })

  it('switches surface frames and light/dark mode logos cleanly', () => {
    render(
      <BrandingPreview
        productName="Acme Commerce"
        lightLogoUrl="/light.png"
        darkLogoUrl="/dark.png"
        style={derived.style}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    const frame = screen.getByTestId('branding-preview-frame')
    expect(frame.getAttribute('data-preview-mode')).toBe('dark')
    expect(frame.className).toContain('dark')
    expect(screen.getByAltText('Acme Commerce logo').getAttribute('src')).toBe('/dark.png')

    fireEvent.click(screen.getByRole('radio', { name: 'Login' }))
    expect(frame.getAttribute('data-preview-surface')).toBe('login')
    expect(screen.getByText('Sign in')).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: 'Portal' }))
    expect(frame.getAttribute('data-preview-surface')).toBe('portal')
    expect(screen.getByText('View orders')).toBeTruthy()
  })

  it('falls back to light logo in dark mode when dark logo is absent', () => {
    render(
      <BrandingPreview
        productName="Acme"
        lightLogoUrl="/light.png"
        darkLogoUrl={null}
        style={derived.style}
      />,
    )

    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(screen.getByAltText('Acme logo').getAttribute('src')).toBe('/light.png')
  })
})
