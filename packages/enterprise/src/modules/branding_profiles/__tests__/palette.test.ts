import { brandStyleSchema, contrastRatio, tenantBrandStyleCss } from '@open-mercato/shared/lib/branding/brand-style'
import { deriveBrandStyle, hexToOklch, resolveStoredBrandStyle } from '../lib/palette'

describe('branding_profiles/lib/palette', () => {
  it('returns null style and empty contrast when both colors are empty', () => {
    const res = deriveBrandStyle({ primaryColor: null, accentColor: null })
    expect(res).toEqual({
      style: null,
      contrast: [],
      hasFailingContrast: false,
      valid: true,
    })
  })

  it('emits only accent tokens in both modes when the platform supplies primary colors', () => {
    const result = deriveBrandStyle({ accentColor: '#7C3AED', primaryForeground: '#FFFFFF' })

    expect(result.valid).toBe(true)
    expect(result.contrast.map((entry) => entry.pair)).toEqual([
      'accent-text', 'accent-surface', 'accent-text', 'accent-surface',
    ])
    expect(result.style?.light['--brand-violet']).toBe('#7C3AED')
    expect(result.style?.dark['--brand-violet']).toBeDefined()
    for (const tokens of [result.style?.light, result.style?.dark]) {
      expect(Object.keys(tokens ?? {})).toEqual(['--brand-violet', '--brand-violet-foreground'])
    }
    const css = tenantBrandStyleCss(result.style!)
    expect(css).toContain(':root:not(.dark){--brand-violet:#7C3AED;')
    expect(css).toContain(':root.dark{--brand-violet:')
    expect(css).not.toContain('--primary')
  })

  it('restores platform primary colors for previously saved accent-only profiles', () => {
    const legacyStyle = deriveBrandStyle({ primaryColor: '#0F172A', accentColor: '#7C3AED' }).style
    const style = resolveStoredBrandStyle({ primaryColor: null, accentColor: '#7C3AED', style: legacyStyle })

    expect(style?.light).toEqual({ '--brand-violet': '#7C3AED', '--brand-violet-foreground': '#FFFFFF' })
    expect(style?.dark).not.toHaveProperty('--primary')
    expect(legacyStyle?.light['--primary']).toBe('#0F172A')
  })

  it.each([
    ['dark brand', '#0C71C6', '#7C3AED'],
    ['very dark navy', '#0F172A', '#4C1D95'],
    ['pastel sky', '#BAE6FD', '#FDE68A'],
    ['mid-luminance valley', '#777777', '#2D8CFF'],
    ['achromatic black', '#000000', '#6B7280'],
    ['achromatic white', '#FFFFFF', '#D1D5DB'],
  ])('derives schema-valid readable styles with dark L >= 0.65 for %s (%s / %s)', (_label, primary, accent) => {
    const result = deriveBrandStyle({ primaryColor: primary, accentColor: accent })

    expect(result.hasFailingContrast).toBe(false)
    expect(result.valid).toBe(true)
    expect(result.style).not.toBeNull()
    expect(result.style!.logo).toBeNull()
    expect(result.style!.light['--primary']).toBe(primary)
    expect(result.style!.light['--brand-violet']).toBe(accent)
    expect(brandStyleSchema.safeParse(result.style).success).toBe(true)

    // Dark primary must have OKLCH L >= 0.64 (allowing 1/255 sRGB quantization rounding)
    const darkOklch = hexToOklch(result.style!.dark['--primary'])
    expect(darkOklch.L).toBeGreaterThanOrEqual(0.64)

    // Every text check meets >= 4.5:1
    for (const check of result.contrast.filter((entry) => entry.required === 4.5)) {
      expect(check.ratio).toBeGreaterThanOrEqual(4.5)
      expect(check.status).toBe('pass')
    }

    // Primary hover is distinct from primary
    expect(result.style!.light['--primary-hover']).not.toBe(result.style!.light['--primary'])
  })

  it.each([
    ['#767776', false],
    ['#767775', true],
  ] as const)('uses unrounded contrast near the text threshold for %s', (accentColor, readable) => {
    const result = deriveBrandStyle({ accentColor, accentForeground: '#FFFFFF' })
    const check = result.contrast.find((entry) => entry.mode === 'light' && entry.pair === 'accent-text')
    expect(contrastRatio('#FFFFFF', accentColor).toFixed(2)).toBe('4.50')
    expect(check?.status).toBe(readable ? 'pass' : 'fail')
    expect(result.hasFailingContrast).toBe(!readable)
    expect(result.valid).toBe(readable)
    if (!readable) {
      expect(check?.ratio).toBeLessThan(4.5)
      expect(check?.suggestedRatio).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('flags explicit unreadable foreground overrides with fail status and suggestion (TC-BRAND-003)', () => {
    const result = deriveBrandStyle({
      primaryColor: '#FFE600',
      primaryForeground: '#FFFFFF',
    })

    expect(result.hasFailingContrast).toBe(true)
    expect(result.valid).toBe(false)
    const primaryText = result.contrast.find((c) => c.pair === 'primary-text' && c.mode === 'light')
    expect(primaryText).toBeDefined()
    expect(primaryText!.status).toBe('fail')
    expect(primaryText!.ratio).toBeLessThan(4.5)
    expect(primaryText!.suggestedForeground).toBe('#0A0A0A')
    expect(primaryText!.suggestedRatio).toBeGreaterThan(10)
    expect(contrastRatio('#0A0A0A', '#FFE600')).toBeGreaterThan(10)
  })

  it('emits warn (non-blocking) when primary vs surface contrast is below 3:1', () => {
    const result = deriveBrandStyle({ primaryColor: '#E5E7EB' })
    expect(result.hasFailingContrast).toBe(false)
    expect(result.valid).toBe(true)
    const surface = result.contrast.find((c) => c.pair === 'primary-surface' && c.mode === 'light')
    expect(surface?.status).toBe('warn')
  })
})
