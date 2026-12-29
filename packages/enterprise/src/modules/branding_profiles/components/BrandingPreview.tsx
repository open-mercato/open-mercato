'use client'

import * as React from 'react'
import type { BrandStyle } from '@open-mercato/shared/lib/branding/brand-style'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@open-mercato/ui/primitives/segmented-control'

export type BrandingPreviewSurface = 'login' | 'backend' | 'portal'
export type BrandingPreviewMode = 'light' | 'dark'

export type BrandingPreviewProps = {
  productName: string
  lightLogoUrl: string | null
  darkLogoUrl: string | null
  style: BrandStyle | null
}

function PreviewLogo({
  src,
  productName,
}: {
  src: string | null
  productName: string
}) {
  const t = useT()
  if (!src) {
    return (
      <span
        aria-hidden="true"
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground"
      >
        {productName.slice(0, 1).toUpperCase()}
      </span>
    )
  }
  return (
    <img
      src={src}
      alt={t('branding_profiles.fields.logo.alt', '{productName} logo', { productName })}
      className="h-6 max-w-28 object-contain"
    />
  )
}

const LIGHT_SURFACE_VARS: Record<string, string> = {
  '--background': '#ffffff',
  '--foreground': '#0a0a0a',
  '--card': '#ffffff',
  '--card-foreground': '#0a0a0a',
  '--muted': '#f5f5f5',
  '--muted-foreground': '#737373',
  '--border': '#e5e5e5',
  '--input': '#e5e5e5',
}

const DEFAULT_ACCENT_VARS = {
  '--brand-violet': '#BC9AFF',
  '--brand-violet-foreground': '#0C0C0C',
}

const PREVIEW_MODE_VARS: Record<BrandingPreviewMode, Record<string, string>> = {
  light: {
    ...LIGHT_SURFACE_VARS,
    ...DEFAULT_ACCENT_VARS,
    '--primary': 'oklch(0.205 0 0)',
    '--primary-hover': 'oklch(0.145 0 0)',
    '--primary-foreground': 'oklch(0.985 0 0)',
  },
  dark: {
    ...DEFAULT_ACCENT_VARS,
    '--primary': 'oklch(0.922 0 0)',
    '--primary-hover': 'oklch(0.85 0 0)',
    '--primary-foreground': 'oklch(0.205 0 0)',
  },
}

export function BrandingPreview({
  productName,
  lightLogoUrl,
  darkLogoUrl,
  style,
}: BrandingPreviewProps) {
  const t = useT()
  const [surface, setSurface] = React.useState<BrandingPreviewSurface>('backend')
  const [mode, setMode] = React.useState<BrandingPreviewMode>('light')

  const activeLogoUrl = mode === 'dark' ? darkLogoUrl ?? lightLogoUrl : lightLogoUrl
  const scopedVars = React.useMemo<React.CSSProperties>(() => {
    const modeTokens = style ? (mode === 'dark' ? style.dark : style.light) : undefined
    const vars = { ...PREVIEW_MODE_VARS[mode] }
    if (modeTokens) {
      for (const [token, value] of Object.entries(modeTokens)) {
        if (typeof value === 'string') {
          vars[token] = value
        }
      }
    }
    return vars as React.CSSProperties
  }, [mode, style])

  return (
    <section
      aria-label={t('branding_profiles.preview.title', 'Live preview')}
      className="space-y-4 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {t('branding_profiles.preview.title', 'Live preview')}
        </h2>
        <SegmentedControl
          size="sm"
          value={mode}
          onValueChange={(next) => setMode(next as BrandingPreviewMode)}
          aria-label={t('branding_profiles.contrast.mode', 'Mode')}
        >
          <SegmentedControlItem value="light">
            {t('branding_profiles.preview.mode.light', 'Light')}
          </SegmentedControlItem>
          <SegmentedControlItem value="dark">
            {t('branding_profiles.preview.mode.dark', 'Dark')}
          </SegmentedControlItem>
        </SegmentedControl>
      </div>

      <SegmentedControl
        size="sm"
        value={surface}
        onValueChange={(next) => setSurface(next as BrandingPreviewSurface)}
        aria-label={t('branding_profiles.sections.surfaces', 'Apply branding to')}
      >
        <SegmentedControlItem value="backend">
          {t('branding_profiles.preview.surface.backend', 'Backend')}
        </SegmentedControlItem>
        <SegmentedControlItem value="login">
          {t('branding_profiles.preview.surface.login', 'Login')}
        </SegmentedControlItem>
        <SegmentedControlItem value="portal">
          {t('branding_profiles.preview.surface.portal', 'Portal')}
        </SegmentedControlItem>
      </SegmentedControl>

      <div
        data-testid="branding-preview-frame"
        data-preview-surface={surface}
        data-preview-mode={mode}
        style={scopedVars}
        className={`overflow-hidden rounded-lg border border-border bg-background text-foreground ${
          mode === 'dark' ? 'dark' : ''
        }`}
      >
        {surface === 'login' ? (
          <div className="flex min-h-64 items-center justify-center bg-muted/40 p-6">
            <div className="w-full max-w-xs space-y-4 rounded-lg border border-border bg-card p-5 shadow-sm">
              <div className="flex items-center gap-2">
                <PreviewLogo src={activeLogoUrl} productName={productName} />
                <span className="truncate text-sm font-semibold">{productName}</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('branding_profiles.preview.login.subtitle', 'Access your workspace')}
              </p>
              <div className="space-y-2" aria-hidden="true">
                <div className="h-8 rounded-md border border-input bg-background" />
                <div className="h-8 rounded-md border border-input bg-background" />
              </div>
              <div className="flex h-8 items-center justify-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground">
                {t('branding_profiles.preview.login.signIn', 'Sign in')}
              </div>
            </div>
          </div>
        ) : null}

        {surface === 'backend' ? (
          <div className="flex min-h-64">
            <aside className="flex w-28 shrink-0 flex-col gap-3 border-r border-border bg-muted/40 p-3">
              <div className="flex items-center gap-2">
                <PreviewLogo src={activeLogoUrl} productName={productName} />
                <span className="truncate text-xs font-semibold">{productName}</span>
              </div>
              <nav className="space-y-1 text-xs" aria-hidden="true">
                <div className="rounded-md bg-primary/10 px-2 py-1.5 font-medium text-primary">
                  {t('branding_profiles.preview.backend.dashboard', 'Dashboard')}
                </div>
                <div className="rounded-md px-2 py-1.5 text-muted-foreground">
                  {t('branding_profiles.preview.backend.orders', 'Orders')}
                </div>
              </nav>
            </aside>
            <div className="flex min-w-0 flex-1 flex-col">
              <header className="flex items-center justify-between border-b border-border px-4 py-2.5">
                <span className="text-xs font-semibold">
                  {t('branding_profiles.preview.backend.dashboard', 'Dashboard')}
                </span>
                <span className="inline-flex items-center rounded-full bg-brand-violet px-2 py-0.5 text-xs font-medium text-brand-violet-foreground">
                  {productName}
                </span>
              </header>
              <div className="flex flex-1 flex-col justify-between gap-4 p-4">
                <div className="grid grid-cols-2 gap-2" aria-hidden="true">
                  <div className="h-14 rounded-md border border-border bg-card p-2" />
                  <div className="h-14 rounded-md border border-border bg-card p-2" />
                </div>
                <div className="flex items-center justify-between border-t border-border pt-3">
                  <span className="border-b-2 border-primary pb-1 text-xs font-medium text-foreground">
                    {t('branding_profiles.preview.backend.orders', 'Orders')}
                  </span>
                  <span className="inline-flex h-7 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground">
                    {t('branding_profiles.preview.backend.primaryAction', 'Create record')}
                  </span>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {surface === 'portal' ? (
          <div className="flex min-h-64 flex-col">
            <header className="flex items-center justify-between border-b border-border bg-card px-4 py-3">
              <div className="flex items-center gap-2">
                <PreviewLogo src={activeLogoUrl} productName={productName} />
                <span className="truncate text-sm font-semibold">{productName}</span>
              </div>
              <span className="text-xs text-muted-foreground">
                {t('branding_profiles.preview.portal.welcome', 'Customer Portal')}
              </span>
            </header>
            <div className="flex flex-1 flex-col items-start justify-center gap-3 bg-muted/40 p-6">
              <div className="text-base font-semibold">
                {t('branding_profiles.preview.portal.welcome', 'Customer Portal')}
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground">
                  {t('branding_profiles.preview.portal.cta', 'View orders')}
                </span>
                <span className="inline-flex h-8 items-center rounded-md bg-brand-violet px-3 text-xs font-medium text-brand-violet-foreground">
                  {productName}
                </span>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  )
}
