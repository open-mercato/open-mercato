import type { BrandStyle } from './brand-style'

export type TenantBrandingSurface = 'backend' | 'portal' | 'auth'

export type TenantBrandingLogo = {
  src: string
  alt?: string
  width?: number
  height?: number
}

export type TenantBranding = {
  productName?: string
  logos?: {
    light: TenantBrandingLogo
    dark?: TenantBrandingLogo
  }
  /** Providers MUST set `logo: null` inside `style`; logos travel in `logos`. */
  style?: BrandStyle
}

export type ProjectedChromeLogo = {
  src: string
  alt?: string
  preserveAspectRatio?: boolean
}

export type ProjectedChromeBrand = {
  name?: string
  logo?: ProjectedChromeLogo | null
  darkLogo?: ProjectedChromeLogo | null
}

/**
 * Pure, browser-safe projection from `TenantBranding` into `BackendChromeBrand`.
 *
 * - `TenantBranding.productName` → `name`
 * - `logos.light` → `logo` (`src` + `alt` only; omits provider-only `width`/`height`)
 * - `logos.dark` → `darkLogo` (`src` + `alt` only; omits provider-only `width`/`height`)
 * - Missing logos stay absent; null/empty branding projects to `null`.
 * - Product-name-only branding projects to `{ name }`.
 */
export function projectTenantBrandingToChromeBrand(
  branding: TenantBranding | null | undefined,
): ProjectedChromeBrand | null {
  if (!branding) return null
  const result: ProjectedChromeBrand = {}
  const trimmedName = typeof branding.productName === 'string' ? branding.productName.trim() : ''
  if (trimmedName.length > 0) {
    result.name = trimmedName
  }
  if (branding.logos?.light?.src) {
    result.logo = branding.logos.light.alt !== undefined
      ? { src: branding.logos.light.src, alt: branding.logos.light.alt }
      : { src: branding.logos.light.src }
  }
  if (branding.logos?.dark?.src) {
    result.darkLogo = branding.logos.dark.alt !== undefined
      ? { src: branding.logos.dark.src, alt: branding.logos.dark.alt }
      : { src: branding.logos.dark.src }
  }
  if (result.name === undefined && result.logo === undefined && result.darkLogo === undefined) {
    return null
  }
  return result
}
