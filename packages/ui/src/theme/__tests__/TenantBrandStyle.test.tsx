import * as React from 'react'
import { render } from '@testing-library/react'
import { TenantBrandStyle, TENANT_BRAND_STYLE_ELEMENT_ID } from '../TenantBrandStyle'
import type { TenantBranding } from '@open-mercato/shared/lib/branding/projection'

const sampleBranding: TenantBranding = {
  productName: 'Acme Commerce',
  style: {
    version: 1,
    logo: null,
    light: {
      '--primary': '#0C71C6',
      '--primary-hover': '#095A9E',
      '--primary-foreground': '#FFFFFF',
    },
    dark: {
      '--primary': '#60A5FA',
      '--primary-hover': '#3B82F6',
      '--primary-foreground': '#0A0A0A',
    },
  },
}

describe('TenantBrandStyle', () => {
  it('renders nothing when branding or style is absent', () => {
    const { container: c1 } = render(<TenantBrandStyle />)
    expect(c1.firstChild).toBeNull()

    const { container: c2 } = render(<TenantBrandStyle branding={null} />)
    expect(c2.firstChild).toBeNull()

    const { container: c3 } = render(<TenantBrandStyle branding={{ productName: 'Only Name' }} />)
    expect(c3.firstChild).toBeNull()
  })

  it('renders <style id="om-tenant-brand"> with unprefixed CSS rules and optional nonce', () => {
    const { container } = render(<TenantBrandStyle branding={sampleBranding} nonce="csp-nonce-1" />)
    const styleEl = container.querySelector(`style#${TENANT_BRAND_STYLE_ELEMENT_ID}`)
    expect(styleEl).not.toBeNull()
    expect(styleEl?.getAttribute('nonce')).toBe('csp-nonce-1')
    expect(styleEl?.textContent).toContain(':root:not(.dark){--primary:#0C71C6;')
    expect(styleEl?.textContent).toContain(':root.dark{--primary:#60A5FA;')
    expect(styleEl?.textContent).not.toContain('html:root')
  })

  it('returns null without throwing when style has a non-null logo or invalid tokens', () => {
    const withLogo: TenantBranding = {
      style: { ...sampleBranding.style!, logo: 'data:image/png;base64,aGVsbG8=' },
    }
    const { container: c1 } = render(<TenantBrandStyle branding={withLogo} />)
    expect(c1.firstChild).toBeNull()

    const invalidStyle = {
      style: {
        ...sampleBranding.style!,
        light: { ...sampleBranding.style!.light, '--primary': 'red;}body{' },
      },
    } as TenantBranding
    const { container: c2 } = render(<TenantBrandStyle branding={invalidStyle} />)
    expect(c2.firstChild).toBeNull()
  })
})
