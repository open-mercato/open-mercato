import { z } from 'zod'

export const HEX_COLOR_REGEX = /^#[0-9a-f]{6}$/i

export const hexColorSchema = z.string().regex(HEX_COLOR_REGEX)

export const brandTokensSchema = z.object({
  '--primary': hexColorSchema,
  '--primary-hover': hexColorSchema,
  '--primary-foreground': hexColorSchema,
  '--brand-lime': hexColorSchema.optional(),
  '--brand-yellow': hexColorSchema.optional(),
  '--brand-violet': hexColorSchema.optional(),
  '--brand-violet-foreground': hexColorSchema.optional(),
}).strict()

export type BrandTokens = z.infer<typeof brandTokensSchema>

/**
 * Relative luminance per WCAG 2.1 (0 = black, 1 = white).
 */
export function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

/**
 * WCAG 2.1 contrast ratio between two `#RRGGBB` colors (range 1..21).
 */
export function contrastRatio(a: string, b: string): number {
  const first = relativeLuminance(a)
  const second = relativeLuminance(b)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

/**
 * Pick the higher-contrast readable foreground (`#FFFFFF` or `#0A0A0A`, falling back to
 * `#000000` only inside the narrow mid-luminance valley where `#0A0A0A` dips below 4.5:1)
 * for any `#RRGGBB` background. Guaranteed ≥ 4.5:1 across all sRGB colors.
 */
export function pickReadableForeground(bg: string): '#FFFFFF' | '#0A0A0A' | '#000000' {
  const whiteRatio = contrastRatio('#FFFFFF', bg)
  const nearBlackRatio = contrastRatio('#0A0A0A', bg)
  if (whiteRatio >= nearBlackRatio && whiteRatio >= 4.5) return '#FFFFFF'
  if (nearBlackRatio >= 4.5) return '#0A0A0A'
  return '#000000'
}

export function isReadableContrast(foreground: string, background: string, minRatio = 4.5): boolean {
  return contrastRatio(foreground, background) >= minRatio
}

const shade = z.union([
  z.literal(50),
  z.literal(100),
  z.literal(200),
  z.literal(300),
  z.literal(400),
  z.literal(500),
  z.literal(600),
  z.literal(700),
  z.literal(800),
  z.literal(900),
  z.literal(950),
])

export const brandStyleSchema = z.object({
  version: z.literal(1),
  logo: z.string().max(1_400_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).nullable(),
  light: brandTokensSchema,
  dark: brandTokensSchema,
  actionShades: z.object({ light: shade, dark: shade }).strict().optional(),
  seeds: z.object({ primary: hexColorSchema, secondary: hexColorSchema, tertiary: hexColorSchema }).strict().optional(),
}).strict().refine((style) => [style.light, style.dark].every((tokens) =>
  isReadableContrast(tokens['--primary-foreground'], tokens['--primary'])
  && isReadableContrast(tokens['--primary-foreground'], tokens['--primary-hover'])
  && [tokens['--brand-lime'], tokens['--brand-yellow'], tokens['--brand-violet']].every(
    (color) => !color || Boolean(tokens['--brand-violet-foreground'] && isReadableContrast(tokens['--brand-violet-foreground'], color)),
  ),
))

const accentOnlyTokensSchema = brandTokensSchema.pick({
  '--brand-violet': true,
  '--brand-violet-foreground': true,
}).required().refine((tokens) =>
  isReadableContrast(tokens['--brand-violet-foreground'], tokens['--brand-violet']),
)

export const tenantBrandStyleSchema = z.union([
  brandStyleSchema,
  z.object({
    version: z.literal(1),
    logo: z.null(),
    light: accentOnlyTokensSchema,
    dark: accentOnlyTokensSchema,
  }).strict(),
])

export type BrandStyle = {
  version: 1
  logo: string | null
  light: Record<string, string>
  dark: Record<string, string>
  actionShades?: { light: number; dark: number }
  seeds?: { primary: string; secondary: string; tertiary: string }
}

export type BrandStyleCssOptions = {
  /**
   * Optional selector prefix prepended directly to `:root` (e.g. `'html'` → `html:root:not(.dark)`).
   * Must be a safe CSS identifier/selector prefix containing no `<`, `>`, `{`, `}`, `;`, or whitespace injection.
   */
  selectorPrefix?: string
}

const SAFE_SELECTOR_PREFIX_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]*$/

export function brandStyleCss(style: BrandStyle, options?: BrandStyleCssOptions): string {
  return renderBrandStyleCss(brandStyleSchema.parse(style), options)
}

export function tenantBrandStyleCss(style: BrandStyle): string {
  return renderBrandStyleCss(tenantBrandStyleSchema.parse(style))
}

function renderBrandStyleCss(style: BrandStyle, options?: BrandStyleCssOptions): string {
  const rawPrefix = options?.selectorPrefix?.trim() ?? ''
  if (rawPrefix && !SAFE_SELECTOR_PREFIX_REGEX.test(rawPrefix)) {
    throw new Error('[internal] Invalid CSS selector prefix')
  }
  const prefix = rawPrefix
  const rule = (selector: string, tokens: Record<string, string | undefined>) =>
    `${prefix}${selector}{${Object.entries(tokens)
      .filter(([, value]) => value)
      .map(([key, value]) => `${key}:${value};`)
      .join('')}}`
  return `${rule(':root:not(.dark)', style.light)}\n${rule(':root.dark', style.dark)}`
}
