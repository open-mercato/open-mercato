import type { StorefrontBranding } from './types'

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const OKLCH_COLOR = /^oklch\(\s*[\d.]+%?\s+[\d.]+%?\s+[\d.]+(?:deg)?\s*(?:\/\s*[\d.]+%?\s*)?\)$/
const BORDER_RADIUS = /^(\d+(?:\.\d+)?|\.\d+)(rem|px)$/

const FONT_STACKS: Readonly<Record<string, string>> = {
  'system-sans': "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
  'system-serif': "Georgia, 'Times New Roman', Times, serif",
  'system-mono': "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
  inter: "'Inter Variable', Inter, sans-serif",
  roboto: "'Roboto', sans-serif",
  'open-sans': "'Open Sans', sans-serif",
  lato: "'Lato', sans-serif",
  montserrat: "'Montserrat', sans-serif",
  poppins: "'Poppins', sans-serif",
  'dm-sans': "'DM Sans', sans-serif",
  merriweather: "'Merriweather', serif",
  'playfair-display': "'Playfair Display', serif",
}

const COLOR_TOKENS: ReadonlyArray<[keyof StorefrontBranding, string]> = [
  ['primaryColor', '--primary'],
  ['primaryForeground', '--primary-foreground'],
  ['accentColor', '--accent'],
  ['accentForeground', '--accent-foreground'],
  ['backgroundColor', '--background'],
  ['foregroundColor', '--foreground'],
]

function safeColor(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  return HEX_COLOR.test(trimmed) || OKLCH_COLOR.test(trimmed) ? trimmed : null
}

function safeRadius(value: string | null | undefined): string | null {
  if (!value) return null
  return value === '0' || BORDER_RADIUS.test(value) ? value : null
}

export function renderBrandingCss(branding: StorefrontBranding | undefined): string {
  if (!branding) return ''
  const declarations: string[] = []
  for (const [key, property] of COLOR_TOKENS) {
    const color = safeColor(branding[key])
    if (color) declarations.push(`${property}:${color}`)
  }
  const base = branding.fontFamilyBase ? FONT_STACKS[branding.fontFamilyBase] : undefined
  if (base) declarations.push(`--font-base:${base}`)
  const heading = branding.fontFamilyHeading ? FONT_STACKS[branding.fontFamilyHeading] : undefined
  if (heading) declarations.push(`--font-heading:${heading}`)
  const radius = safeRadius(branding.borderRadius)
  if (radius) declarations.push(`--radius:${radius}`)
  return declarations.length ? `:root{${declarations.join(';')}}` : ''
}

