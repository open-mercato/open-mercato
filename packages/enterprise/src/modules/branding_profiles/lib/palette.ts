import {
  tenantBrandStyleSchema,
  contrastRatio,
  HEX_COLOR_REGEX,
  pickReadableForeground,
  type BrandStyle,
} from '@open-mercato/shared/lib/branding/brand-style'

export type ContrastCheckStatus = 'pass' | 'warn' | 'fail'

export type ContrastCheckEntry = {
  pair: string
  mode: 'light' | 'dark'
  foreground: string
  background: string
  ratio: number
  required: number
  status: ContrastCheckStatus
  suggestedForeground?: '#FFFFFF' | '#0A0A0A' | '#000000'
  suggestedRatio?: number
}

export type DeriveBrandStyleInput = {
  primaryColor?: string | null
  accentColor?: string | null
  primaryForeground?: string | null
  accentForeground?: string | null
}

export type DeriveBrandStyleResult = {
  style: BrandStyle | null
  contrast: ContrastCheckEntry[]
  hasFailingContrast: boolean
  valid: boolean
}

const LIGHT_SURFACE_BG = '#FFFFFF'
const DARK_SURFACE_BG = '#09090B'

type Oklch = { L: number; C: number; h: number }

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
  if (c <= 0.0031308) return 12.92 * c
  return 1.055 * (c ** (1 / 2.4)) - 0.055
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ]
}

function rgbToHex(r: number, g: number, b: number): string {
  const toByte = (v: number) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0').toUpperCase()
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`
}

export function hexToOklch(hex: string): Oklch {
  const [sr, sg, sb] = hexToRgb(hex)
  const r = srgbToLinear(sr)
  const g = srgbToLinear(sg)
  const b = srgbToLinear(sb)

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s

  const C = Math.sqrt(A * A + B * B)
  const h = C < 1e-6 ? 0 : (Math.atan2(B, A) * 180) / Math.PI
  return { L, C, h: h < 0 ? h + 360 : h }
}

function oklchToLinearRgb(L: number, C: number, hDeg: number): [number, number, number] {
  const hRad = (hDeg * Math.PI) / 180
  const a = C * Math.cos(hRad)
  const b = C * Math.sin(hRad)

  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3

  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
}

function inGamut([r, g, b]: [number, number, number]): boolean {
  const eps = 1e-4
  return r >= -eps && r <= 1 + eps && g >= -eps && g <= 1 + eps && b >= -eps && b <= 1 + eps
}

export function oklchToHex({ L, C, h }: Oklch): string {
  const clampedL = clamp01(L)
  if (clampedL <= 0) return '#000000'
  if (clampedL >= 1) return '#FFFFFF'

  let low = 0
  let high = Math.max(0, C)
  let rgb = oklchToLinearRgb(clampedL, high, h)
  if (!inGamut(rgb)) {
    for (let i = 0; i < 18; i += 1) {
      const mid = (low + high) / 2
      const probe = oklchToLinearRgb(clampedL, mid, h)
      if (inGamut(probe)) {
        low = mid
        rgb = probe
      } else {
        high = mid
      }
    }
    rgb = oklchToLinearRgb(clampedL, low, h)
  }
  return rgbToHex(linearToSrgb(rgb[0]), linearToSrgb(rgb[1]), linearToSrgb(rgb[2]))
}

function normalizeHex(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().toUpperCase()
  return HEX_COLOR_REGEX.test(trimmed) ? trimmed : null
}

function displayRatio(ratio: number): number {
  return Math.floor(ratio * 100) / 100
}

function deriveLightHover(baseHex: string, fgHex: string, fgIsAuto: boolean): string {
  const oklch = hexToOklch(baseHex)
  const targetL = oklch.L < 0.16 ? Math.min(0.95, oklch.L + 0.08) : Math.max(0.05, oklch.L - 0.06)
  let hover = oklchToHex({ L: targetL, C: oklch.C, h: oklch.h })

  if (fgIsAuto && contrastRatio(fgHex, hover) < 4.5) {
    // Near the mid-luminance valley a -0.06 lightness step can dip below 4.5:1
    // against a dark foreground; step in the contrast-increasing direction instead.
    const direction = fgHex === '#FFFFFF' ? -1 : 1
    for (let delta = 0.04; delta <= 0.3; delta += 0.02) {
      const candidate = oklchToHex({
        L: clamp01(oklch.L + direction * delta),
        C: oklch.C,
        h: oklch.h,
      })
      if (contrastRatio(fgHex, candidate) >= 4.5) {
        hover = candidate
        break
      }
    }
  }

  return hover
}

function deriveDarkVariant(baseHex: string): { color: string; hover: string; foreground: '#FFFFFF' | '#0A0A0A' | '#000000' } {
  const oklch = hexToOklch(baseHex)
  const darkL = Math.max(0.65, Math.min(0.86, oklch.L < 0.65 ? 0.72 : oklch.L))
  const color = oklchToHex({ L: darkL, C: oklch.C, h: oklch.h })
  const hoverL = darkL > 0.8 ? Math.max(0.65, darkL - 0.06) : Math.min(0.92, darkL + 0.06)
  const hover = oklchToHex({ L: hoverL, C: oklch.C, h: oklch.h })
  const foreground = pickReadableForeground(color)
  return { color, hover, foreground }
}

function checkTextPair(
  pair: string,
  mode: 'light' | 'dark',
  foreground: string,
  background: string,
): ContrastCheckEntry {
  const rawRatio = contrastRatio(foreground, background)
  const ratio = displayRatio(rawRatio)
  const status: ContrastCheckStatus = rawRatio >= 4.5 ? 'pass' : 'fail'
  if (status === 'fail') {
    const suggestedForeground = pickReadableForeground(background)
    const suggestedRatio = displayRatio(contrastRatio(suggestedForeground, background))
    return { pair, mode, foreground, background, ratio, required: 4.5, status, suggestedForeground, suggestedRatio }
  }
  return { pair, mode, foreground, background, ratio, required: 4.5, status }
}

function checkSurfacePair(
  pair: string,
  mode: 'light' | 'dark',
  color: string,
  surfaceBackground: string,
): ContrastCheckEntry {
  const rawRatio = contrastRatio(color, surfaceBackground)
  const ratio = displayRatio(rawRatio)
  const status: ContrastCheckStatus = rawRatio >= 3.0 ? 'pass' : 'warn'
  return { pair, mode, foreground: color, background: surfaceBackground, ratio, required: 3.0, status }
}

export function resolveStoredBrandStyle(
  profile: { primaryColor: string | null; accentColor: string | null; style: BrandStyle | null },
): BrandStyle | null {
  const { primaryColor, accentColor, style } = profile
  if (primaryColor !== null || !accentColor || !style?.light?.['--primary']) return style

  const result = deriveBrandStyle({
    accentColor,
    accentForeground: style.light['--brand-violet-foreground'],
  })
  return result.valid ? result.style : null
}

/**
 * Derive a WCAG-checked `BrandStyle` (with `logo: null`) and full contrast report
 * from tenant primary and/or accent hex colors. Pure and browser-safe.
 */
export function deriveBrandStyle(input: DeriveBrandStyleInput): DeriveBrandStyleResult {
  const primaryHex = normalizeHex(input.primaryColor)
  const accentHex = normalizeHex(input.accentColor)

  if (!primaryHex && !accentHex) {
    return { style: null, contrast: [], hasFailingContrast: false, valid: true }
  }

  const lightTokens: Record<string, string> = {}
  const darkTokens: Record<string, string> = {}
  const contrast: ContrastCheckEntry[] = []

  if (primaryHex) {
    const explicitPrimaryFg = normalizeHex(input.primaryForeground)
    const lightPrimaryFg = explicitPrimaryFg ?? pickReadableForeground(primaryHex)
    const lightPrimaryHover = deriveLightHover(primaryHex, lightPrimaryFg, explicitPrimaryFg === null)
    const darkPrimary = deriveDarkVariant(primaryHex)

    lightTokens['--primary'] = primaryHex
    lightTokens['--primary-hover'] = lightPrimaryHover
    lightTokens['--primary-foreground'] = lightPrimaryFg
    darkTokens['--primary'] = darkPrimary.color
    darkTokens['--primary-hover'] = darkPrimary.hover
    darkTokens['--primary-foreground'] = darkPrimary.foreground

    contrast.push(
      checkTextPair('primary-text', 'light', lightPrimaryFg, primaryHex),
      checkTextPair('primary-hover-text', 'light', lightPrimaryFg, lightPrimaryHover),
      checkSurfacePair('primary-surface', 'light', primaryHex, LIGHT_SURFACE_BG),
      checkTextPair('primary-text', 'dark', darkPrimary.foreground, darkPrimary.color),
      checkTextPair('primary-hover-text', 'dark', darkPrimary.foreground, darkPrimary.hover),
      checkSurfacePair('primary-surface', 'dark', darkPrimary.color, DARK_SURFACE_BG),
    )
  }

  if (accentHex) {
    const explicitAccentFg = normalizeHex(input.accentForeground)
    const lightAccentFg = explicitAccentFg ?? pickReadableForeground(accentHex)
    const darkAccent = deriveDarkVariant(accentHex)

    lightTokens['--brand-violet'] = accentHex
    lightTokens['--brand-violet-foreground'] = lightAccentFg
    darkTokens['--brand-violet'] = darkAccent.color
    darkTokens['--brand-violet-foreground'] = darkAccent.foreground

    contrast.push(
      checkTextPair('accent-text', 'light', lightAccentFg, accentHex),
      checkSurfacePair('accent-surface', 'light', accentHex, LIGHT_SURFACE_BG),
      checkTextPair('accent-text', 'dark', darkAccent.foreground, darkAccent.color),
      checkSurfacePair('accent-surface', 'dark', darkAccent.color, DARK_SURFACE_BG),
    )
  }

  const style: BrandStyle = {
    version: 1,
    logo: null,
    light: lightTokens,
    dark: darkTokens,
    ...(primaryHex ? {
      seeds: { primary: primaryHex, secondary: primaryHex, tertiary: accentHex ?? primaryHex },
    } : {}),
  }

  const hasFailingContrast = contrast.some((entry) => entry.status === 'fail')
  const parsed = tenantBrandStyleSchema.safeParse(style)
  const valid = !hasFailingContrast && parsed.success

  return { style, contrast, hasFailingContrast, valid }
}
