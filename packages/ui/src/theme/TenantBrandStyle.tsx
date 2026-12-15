import { tenantBrandStyleCss } from '@open-mercato/shared/lib/branding/brand-style'
import type { TenantBranding } from '@open-mercato/shared/lib/branding/projection'

export const TENANT_BRAND_STYLE_ELEMENT_ID = 'om-tenant-brand'

export type TenantBrandStyleProps = {
  branding?: TenantBranding | null
  nonce?: string
}

/**
 * Server-rendered per-tenant brand stylesheet.
 *
 * Emits `<style id="om-tenant-brand">` before first paint when `branding.style` is valid
 * and has `logo: null`. Renders nothing when branding or style is absent or invalid so
 * corrupt provider data can never break a page.
 */
export function TenantBrandStyle({ branding, nonce }: TenantBrandStyleProps) {
  const style = branding?.style
  if (!style || style.logo !== null) return null
  let css: string
  try {
    css = tenantBrandStyleCss(style)
  } catch {
    return null
  }
  return (
    <style
      id={TENANT_BRAND_STYLE_ELEMENT_ID}
      nonce={nonce}
      dangerouslySetInnerHTML={{ __html: css }}
    />
  )
}
