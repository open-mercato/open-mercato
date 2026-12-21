"use client"

import { useOptionalLocale } from '@open-mercato/shared/lib/i18n/context'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale/types'
import type { Locale as DateFnsLocale } from 'date-fns/locale'
import { resolveDateFnsLocale } from './date-fns-locales'
import { useDateLocaleSettings } from './date-locale-settings'
import { getActiveDateLocaleSettings } from './date-locale-store'

export { resolveDateFnsLocale }

export type TimeDisplayFormat = '12h' | '24h'

/** The date-fns locale for the active `I18nProvider` locale, or `undefined` outside a provider. */
export function useDateFnsLocale(): DateFnsLocale | undefined {
  return resolveDateFnsLocale(useOptionalLocale())
}

/**
 * Whether a locale writes the time of day on a 12- or 24-hour clock.
 *
 * Asked of `Intl` rather than a "not English means 24h" heuristic, because that heuristic is
 * wrong for two of the five locales this repo ships: Korean is a 12-hour locale (오전/오후), as
 * is English, while Polish, German and Spanish are not. `12h` is the fallback when `Intl` cannot
 * answer, matching the `TimePicker` primitive's own default.
 */
// Constructing an `Intl.DateTimeFormat` costs ~40x using one, and this runs on every render of
// every time picker — so the answer is kept per locale, exactly as `date-format.ts` caches its
// formatters. The key space is the locales a deployment ships and the answer never changes.
const timeFormatCache = new Map<string, TimeDisplayFormat>()

export function deriveTimeDisplayFormat(locale?: string | null): TimeDisplayFormat {
  if (!locale) return '12h'
  const cached = timeFormatCache.get(locale)
  if (cached) return cached
  let resolved: TimeDisplayFormat = '12h'
  try {
    if (new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hour12 === false) {
      resolved = '24h'
    }
  } catch {
    resolved = '12h'
  }
  timeFormatCache.set(locale, resolved)
  return resolved
}

export function resolveTimeDisplayFormat(
  locale?: string | null,
  settings: Pick<ResolvedDateLocaleSettings, 'locale' | 'timeFormat'> = getActiveDateLocaleSettings(),
): TimeDisplayFormat {
  const unquoted = settings.timeFormat?.replace(/'(?:[^']|'')*'?/g, '')
  if (unquoted) {
    if (unquoted.includes('H') || unquoted.includes('k')) return '24h'
    if (unquoted.includes('h') || unquoted.includes('K')) return '12h'
  }
  return deriveTimeDisplayFormat(settings.locale ?? locale)
}

/**
 * The clock convention of the active date/time settings, falling back to the `I18nProvider`
 * locale (`12h` outside a provider).
 */
export function useTimeDisplayFormat(): TimeDisplayFormat {
  return resolveTimeDisplayFormat(useOptionalLocale(), useDateLocaleSettings())
}
