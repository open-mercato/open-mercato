/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { deriveBrandStyle } from '../lib/palette'
import { BrandingPreview } from '../components/BrandingPreview'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback = key, params?: { productName?: string }) =>
    fallback.replace('{productName}', params?.productName ?? ''),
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

  it('restores platform primary and accent when cleared inside a branded page', () => {
    const ancestorStyle = {
      '--primary': '#0C71C6',
      '--brand-violet': '#7C3AED',
    } as React.CSSProperties
    const preview = (style: typeof derived.style) => (
      <div style={ancestorStyle}>
        <BrandingPreview productName="Acme" lightLogoUrl={null} darkLogoUrl={null} style={style} />
      </div>
    )
    const { rerender } = render(preview(derived.style))
    const frame = screen.getByTestId('branding-preview-frame')
    expect(frame.style.getPropertyValue('--brand-violet')).toBe('#7C3AED')

    rerender(preview(deriveBrandStyle({ primaryColor: '#0C71C6' }).style))
    expect(frame.style.getPropertyValue('--primary')).toBe('#0C71C6')
    expect(frame.style.getPropertyValue('--brand-violet')).toBe('#BC9AFF')
    expect(frame.style.getPropertyValue('--brand-violet-foreground')).toBe('#0C0C0C')

    rerender(preview(deriveBrandStyle({ accentColor: '#7C3AED' }).style))
    expect(frame.style.getPropertyValue('--primary')).toBe('oklch(0.205 0 0)')
    expect(frame.style.getPropertyValue('--brand-violet')).toBe('#7C3AED')
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(frame.style.getPropertyValue('--primary')).toBe('oklch(0.922 0 0)')
    expect(frame.style.getPropertyValue('--brand-violet')).toBe(derived.style?.dark['--brand-violet'])
    fireEvent.click(screen.getByRole('radio', { name: 'Light' }))

    rerender(preview(null))
    expect(frame.style.getPropertyValue('--primary')).toBe('oklch(0.205 0 0)')
    expect(frame.style.getPropertyValue('--primary-hover')).toBe('oklch(0.145 0 0)')
    expect(frame.style.getPropertyValue('--primary-foreground')).toBe('oklch(0.985 0 0)')

    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(frame.style.getPropertyValue('--primary')).toBe('oklch(0.922 0 0)')
    expect(frame.style.getPropertyValue('--brand-violet')).toBe('#BC9AFF')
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
