'use client'

import * as React from 'react'
import {
  HEX_COLOR_REGEX,
  pickReadableForeground,
  type BrandStyle,
} from '@open-mercato/shared/lib/branding/brand-style'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { LogoSlotState } from './BrandingLogoField'

export type SerializedLogo = {
  url: string
  bytes: number
  mimeType: string
}

export type SerializedProfile = {
  id: string
  productName: string | null
  primaryColor: string | null
  accentColor: string | null
  logoLight: SerializedLogo | null
  logoDark: SerializedLogo | null
  applyToLogin: boolean
  applyToPortal: boolean
  style: BrandStyle | null
  updatedAt: string
}

export type ProfileApiPayload = {
  profile: SerializedProfile | null
  defaults: { productName: string }
}

export type BrandingFormValues = {
  productName: string
  primaryColor: string
  accentColor: string
  primaryForeground: string
  accentForeground: string
  applyToLogin: boolean
  applyToPortal: boolean
  updatedAt: string
}

export const BRANDING_FORM_ID = 'branding-profile-form'

function resolveExplicitForeground(
  bgHex: string | null | undefined,
  storedFg: string | undefined,
): string {
  if (!bgHex || !storedFg || !HEX_COLOR_REGEX.test(bgHex) || !HEX_COLOR_REGEX.test(storedFg)) {
    return ''
  }
  const autoFg = pickReadableForeground(bgHex).toUpperCase()
  const actualFg = storedFg.toUpperCase()
  return actualFg !== autoFg ? actualFg : ''
}

export function toFormValues(profile: SerializedProfile | null): BrandingFormValues {
  const lightTokens = profile?.style?.light
  return {
    productName: profile?.productName ?? '',
    primaryColor: profile?.primaryColor ?? '',
    accentColor: profile?.accentColor ?? '',
    primaryForeground: resolveExplicitForeground(
      profile?.primaryColor,
      lightTokens?.['--primary-foreground'],
    ),
    accentForeground: resolveExplicitForeground(
      profile?.accentColor,
      lightTokens?.['--brand-violet-foreground'],
    ),
    applyToLogin: profile?.applyToLogin ?? true,
    applyToPortal: profile?.applyToPortal ?? true,
    updatedAt: profile?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
  }
}

export function toLogoSlot(logo: SerializedLogo | null | undefined): LogoSlotState {
  if (!logo) return { previewUrl: null }
  return { previewUrl: logo.url, bytes: logo.bytes, mimeType: logo.mimeType }
}

export function cleanHex(value: string): string | null {
  const trimmed = value.trim().toUpperCase()
  return HEX_COLOR_REGEX.test(trimmed) ? trimmed : null
}

export function buildBrandingSavePayload(
  values: BrandingFormValues,
  lightLogo: LogoSlotState,
  darkLogo: LogoSlotState,
): Record<string, unknown> {
  return {
    productName: values.productName.trim() || null,
    primaryColor: values.primaryColor.trim() ? values.primaryColor.trim().toUpperCase() : null,
    accentColor: values.accentColor.trim() ? values.accentColor.trim().toUpperCase() : null,
    ...(values.primaryForeground.trim()
      ? { primaryForeground: values.primaryForeground.trim().toUpperCase() }
      : {}),
    ...(values.accentForeground.trim()
      ? { accentForeground: values.accentForeground.trim().toUpperCase() }
      : {}),
    ...(lightLogo.pendingPayload !== undefined ? { logoLight: lightLogo.pendingPayload } : {}),
    ...(darkLogo.pendingPayload !== undefined ? { logoDark: darkLogo.pendingPayload } : {}),
    applyToLogin: Boolean(values.applyToLogin),
    applyToPortal: Boolean(values.applyToPortal),
  }
}

export function DraftObserver({
  values,
  onSync,
}: {
  values: Record<string, unknown>
  onSync: (next: BrandingFormValues) => void
}) {
  const productName = typeof values.productName === 'string' ? values.productName : ''
  const primaryColor = typeof values.primaryColor === 'string' ? values.primaryColor : ''
  const accentColor = typeof values.accentColor === 'string' ? values.accentColor : ''
  const primaryForeground = typeof values.primaryForeground === 'string' ? values.primaryForeground : ''
  const accentForeground = typeof values.accentForeground === 'string' ? values.accentForeground : ''
  const applyToLogin = typeof values.applyToLogin === 'boolean' ? values.applyToLogin : true
  const applyToPortal = typeof values.applyToPortal === 'boolean' ? values.applyToPortal : true
  const updatedAt = typeof values.updatedAt === 'string' ? values.updatedAt : OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION

  React.useEffect(() => {
    onSync({
      productName,
      primaryColor,
      accentColor,
      primaryForeground,
      accentForeground,
      applyToLogin,
      applyToPortal,
      updatedAt,
    })
  }, [
    productName,
    primaryColor,
    accentColor,
    primaryForeground,
    accentForeground,
    applyToLogin,
    applyToPortal,
    updatedAt,
    onSync,
  ])

  return null
}
