import {
  brandStyleCss,
  brandStyleSchema,
  contrastRatio,
  isReadableContrast,
  pickReadableForeground,
  relativeLuminance,
  tenantBrandStyleCss,
  tenantBrandStyleSchema,
  type BrandStyle,
} from '../brand-style'

const validStyle: BrandStyle = {
  version: 1,
  logo: null,
  light: {
    '--primary': '#124488',
    '--primary-hover': '#113366',
    '--primary-foreground': '#FFFFFF',
    '--brand-violet': '#6D28D9',
    '--brand-violet-foreground': '#FFFFFF',
  },
  dark: {
    '--primary': '#AACCFF',
    '--primary-hover': '#88AADD',
    '--primary-foreground': '#0A0A0A',
    '--brand-violet': '#C4B5FD',
    '--brand-violet-foreground': '#0A0A0A',
  },
}

describe('shared/lib/branding/brand-style', () => {
  it('computes WCAG 2.1 relative luminance and reference contrast ratios', () => {
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 5)
    expect(relativeLuminance('#FFFFFF')).toBeCloseTo(1, 5)
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 5)
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5)
    // #767676 on white is the classic WCAG AA 4.54:1 boundary
    expect(contrastRatio('#767676', '#FFFFFF')).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio('#767676', '#FFFFFF')).toBeLessThan(4.6)
    expect(isReadableContrast('#767676', '#FFFFFF')).toBe(true)
    expect(isReadableContrast('#777777', '#FFFFFF')).toBe(false)
  })

  it('picks readable foreground (#FFFFFF or #0A0A0A) by higher contrast', () => {
    expect(pickReadableForeground('#124488')).toBe('#FFFFFF')
    expect(pickReadableForeground('#000000')).toBe('#FFFFFF')
    expect(pickReadableForeground('#FFE600')).toBe('#0A0A0A')
    expect(pickReadableForeground('#FFFFFF')).toBe('#0A0A0A')
    expect(pickReadableForeground('#AACCFF')).toBe('#0A0A0A')
  })

  it('serializes CSS without prefix by default and prepends selectorPrefix when provided', () => {
    const defaultCss = brandStyleCss(validStyle)
    expect(defaultCss).toBe(
      ':root:not(.dark){--primary:#124488;--primary-hover:#113366;--primary-foreground:#FFFFFF;--brand-violet:#6D28D9;--brand-violet-foreground:#FFFFFF;}\n'
      + ':root.dark{--primary:#AACCFF;--primary-hover:#88AADD;--primary-foreground:#0A0A0A;--brand-violet:#C4B5FD;--brand-violet-foreground:#0A0A0A;}',
    )

    const prefixedCss = brandStyleCss(validStyle, { selectorPrefix: 'html' })
    expect(prefixedCss).toContain('html:root:not(.dark){--primary:#124488;')
    expect(prefixedCss).toContain('html:root.dark{--primary:#AACCFF;')
  })

  it('rejects unsafe selectorPrefix values and CSS-injection token values', () => {
    expect(() => brandStyleCss(validStyle, { selectorPrefix: 'html}</style><script>' })).toThrow()
    expect(() => brandStyleCss(validStyle, { selectorPrefix: 'html;body' })).toThrow()

    const injected = {
      ...validStyle,
      light: { ...validStyle.light, '--primary': '#124488}</style><script>alert(1)</script>' },
    }
    expect(brandStyleSchema.safeParse(injected).success).toBe(false)
    expect(() => brandStyleCss(injected as BrandStyle)).toThrow()
  })

  it('accepts readable accent-only tenant tokens while preserving the original style contract', () => {
    const accentOnlyStyle = {
      version: 1 as const,
      logo: null,
      light: { '--brand-violet': '#6D28D9', '--brand-violet-foreground': '#FFFFFF' },
      dark: { '--brand-violet': '#C4B5FD', '--brand-violet-foreground': '#0A0A0A' },
    }
    expect(brandStyleSchema.safeParse(accentOnlyStyle).success).toBe(false)
    expect(tenantBrandStyleSchema.safeParse(accentOnlyStyle).success).toBe(true)
    expect(tenantBrandStyleCss(accentOnlyStyle)).not.toContain('--primary')
    expect(tenantBrandStyleSchema.safeParse({
      ...accentOnlyStyle,
      light: { ...accentOnlyStyle.light, '--primary': '#124488' },
    }).success).toBe(false)
    expect(tenantBrandStyleSchema.safeParse({
      ...accentOnlyStyle,
      dark: { ...accentOnlyStyle.dark, '--brand-violet-foreground': '#FFFFFF' },
    }).success).toBe(false)
  })

  it('rejects disallowed token names and unreadable contrast pairs', () => {
    const disallowedToken = {
      ...validStyle,
      light: { ...validStyle.light, '--status-error-bg': '#000000' },
    }
    expect(brandStyleSchema.safeParse(disallowedToken).success).toBe(false)

    const lowContrast = {
      ...validStyle,
      light: { ...validStyle.light, '--primary': '#FFE600', '--primary-foreground': '#FFFFFF' },
    }
    expect(brandStyleSchema.safeParse(lowContrast).success).toBe(false)
  })
})
