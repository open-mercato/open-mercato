import { decimalToString, isDecimalInput, type DecimalInput } from './decimal'

type LocaleNumberSeparators = { group: string; decimal: string }

const DEFAULT_SEPARATORS: LocaleNumberSeparators = { group: ',', decimal: '.' }
const separatorCache = new Map<string, LocaleNumberSeparators>()

const UNICODE_MINUS_SIGNS = /[−‒–—]/g
const GROUP_LIKE_CHARACTER = /[\s'’ʼ]/
const GROUP_LIKE_SEPARATOR_IN_POSITION = /(\d)[\s'’ʼ](?=\d{3}(?!\d))/g
const NORMALIZED_NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i

/**
 * Group and decimal separators the given locale uses, derived from `Intl` rather than
 * assumed, so grouping characters such as the narrow no-break space (`fr-FR`) are covered.
 */
export function resolveLocaleNumberSeparators(locale?: string): LocaleNumberSeparators {
  const cacheKey = locale ?? ''
  const cached = separatorCache.get(cacheKey)
  if (cached) return cached
  let resolved = DEFAULT_SEPARATORS
  try {
    const parts = new Intl.NumberFormat(locale, {
      useGrouping: true,
      minimumFractionDigits: 1,
    }).formatToParts(12345.6)
    const group = parts.find((part) => part.type === 'group')?.value ?? DEFAULT_SEPARATORS.group
    const decimal = parts.find((part) => part.type === 'decimal')?.value ?? DEFAULT_SEPARATORS.decimal
    resolved = { group, decimal }
  } catch {
    resolved = DEFAULT_SEPARATORS
  }
  separatorCache.set(cacheKey, resolved)
  return resolved
}

function isValidGrouping(integerPart: string, separator: string): boolean {
  const digits = integerPart.replace(/^[+-]/, '')
  const segments = digits.split(separator)
  if (segments.length < 2) return true
  const [first, ...rest] = segments
  if (!/^\d{1,3}$/.test(first)) return false
  return rest.every((segment) => /^\d{3}$/.test(segment))
}

/**
 * Parses a user-typed number written in the conventions of `locale` — `110,70` under `pl-PL`,
 * `1 234,56` under `fr-FR`, `1,234.56` under `en-US`. Returns `null` when the input is not a
 * number, never a silent `0`, so callers can tell "unparseable" apart from "zero".
 *
 * Both `,` and `.` are accepted as the decimal separator whichever way the locale runs, because
 * users type the shape their keyboard offers. A SINGLE `,` or `.` is therefore always the decimal
 * point, in every locale: `1.500` is 1.5 under `de-DE` just as it is under `en-US`. Reading a lone
 * separator as grouping instead would turn `1.500` into 1500 with no visible cue — a silent 1000×
 * on a money field, and three- and four-decimal unit prices are ordinary here. Grouping is
 * recognized only where it is unambiguous: at least two separators (`1.234.567`), or a whitespace
 * or apostrophe separator standing in a valid group-of-three position (`1 234,56`, `1’234.5`).
 * Whitespace and apostrophes anywhere else are not absorbed — `1 2` is rejected rather than read
 * as 12 — so a mistyped or pasted value surfaces as an error instead of a different number.
 *
 * Use it only on strings a user typed. Values arriving from an API or the database are already
 * numbers and MUST NOT go through it.
 */
export function parseLocaleNumber(input: string | null | undefined, locale?: string): number | null {
  const normalized = normalizeLocaleNumber(input, locale)
  if (normalized === null) return null
  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Same parsing rules as `parseLocaleNumber`, but returns the exact decimal string
 * (`1 234,567891234567891` → `1234.567891234567891`) instead of a lossy JS `number`.
 * Use it for money and FX values a user typed.
 */
export function parseLocaleDecimal(input: string | null | undefined, locale?: string): string | null {
  const normalized = normalizeLocaleNumber(input, locale)
  if (normalized === null || !isDecimalInput(normalized)) return null
  return decimalToString(normalized)
}

/**
 * Same parsing rules as `parseLocaleNumber`, but returns the canonical dot-decimal STRING
 * (`'1234.56'`, `'-110.70'`, `'1e3'`) instead of a JavaScript number, so callers that must keep
 * exact decimal digits — money columns such as `numeric(16,2)` — can validate precision and
 * forward the value without a lossy round-trip through floating point. Returns `null` for the
 * same inputs `parseLocaleNumber` rejects.
 */
export function normalizeLocaleNumberInput(input: string | null | undefined, locale?: string): string | null {
  const normalized = normalizeLocaleNumber(input, locale)
  if (normalized === null) return null
  return Number.isFinite(Number(normalized)) ? normalized : null
}

function normalizeLocaleNumber(input: string | null | undefined, locale?: string): string | null {
  if (input == null) return null
  const trimmed = input.trim()
  if (!trimmed) return null

  const { group } = resolveLocaleNumberSeparators(locale)
  let candidate = trimmed.replace(UNICODE_MINUS_SIGNS, '-')
  if (group && group !== ',' && group !== '.' && !GROUP_LIKE_CHARACTER.test(group)) {
    candidate = candidate.split(group).join(' ')
  }
  candidate = candidate.replace(GROUP_LIKE_SEPARATOR_IN_POSITION, '$1')
  if (!candidate) return null

  const hasComma = candidate.includes(',')
  const hasDot = candidate.includes('.')
  let decimalSeparator: string | null = null
  if (hasComma && hasDot) {
    decimalSeparator = candidate.lastIndexOf(',') > candidate.lastIndexOf('.') ? ',' : '.'
  } else if (hasComma || hasDot) {
    const separator = hasComma ? ',' : '.'
    const segments = candidate.split(separator)
    decimalSeparator = segments.length > 2 ? null : separator
  }

  const groupSeparator = decimalSeparator
    ? decimalSeparator === ','
      ? '.'
      : ','
    : hasComma
      ? ','
      : '.'
  const [integerPart, ...fractionParts] = decimalSeparator ? candidate.split(decimalSeparator) : [candidate]
  if (fractionParts.length > 1) return null
  if (!isValidGrouping(integerPart, groupSeparator)) return null
  if (fractionParts.length && fractionParts[0].includes(groupSeparator)) return null

  const normalized = `${integerPart.split(groupSeparator).join('')}${fractionParts.length ? `.${fractionParts[0]}` : ''}`
  if (!NORMALIZED_NUMBER.test(normalized)) return null
  return normalized
}

/**
 * Renders a number as the text an input field should show under `locale` — `2,5` under
 * `pl-PL`, `2.5` under `en-US`. Unlike `String()`, which always emits a dot, the result uses
 * the locale's decimal separator, so a value redisplayed after blur or reload matches what the
 * user typed and what the rest of the UI shows. No grouping is applied, and the output always
 * round-trips through `parseLocaleNumber`.
 */
export function formatLocaleNumberInput(value: number, locale?: string): string {
  const serialized = String(value)
  const { decimal } = resolveLocaleNumberSeparators(locale)
  return decimal === '.' ? serialized : serialized.replace('.', decimal)
}

/**
 * Exact counterpart of `formatLocaleNumberInput` for decimal strings: renders every digit
 * (`1234.567891234567891234` → `1234,567891234567891234` under `pl-PL`) in plain notation,
 * without grouping. The output round-trips through `parseLocaleDecimal`.
 */
export function formatLocaleDecimalInput(value: DecimalInput, locale?: string): string {
  const serialized = decimalToString(value)
  const { decimal } = resolveLocaleNumberSeparators(locale)
  return decimal === '.' ? serialized : serialized.replace('.', decimal)
}

export function parseNumberWithDefault(
  raw: string | null | undefined,
  fallback: number,
  options?: { min?: number; integer?: boolean },
): number {
  if (raw == null) return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const value = options?.integer ? Number.parseInt(trimmed, 10) : Number(trimmed)
  if (!Number.isFinite(value)) return fallback
  const min = options?.min ?? -Infinity
  if (value < min) return fallback
  return value
}
