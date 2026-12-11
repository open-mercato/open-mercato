import { brandStyleSchema, contrastRatio } from '@open-mercato/shared/lib/branding/brand-style'
import { deriveBrandStyle, hexToOklch } from '../lib/palette'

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
