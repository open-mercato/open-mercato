const CONTROL_OR_INVISIBLE_PATTERN = /[\p{Cc}\p{Cf}\u2028\u2029]/u
const ANGLE_BRACKET_PATTERN = /[<>]/
const UNICODE_DOT_PATTERN = /[\u3002\uFF0E\uFF61\u2024]/g

const URI_SCHEME_NAME_PATTERN = /^[a-z][a-z0-9+.-]{0,31}$/i
const CLICKABLE_SCHEME_PATTERN = /(?:^|[^\p{L}\p{N}_-])(?:mailto|tel|sms|javascript|data|vbscript):/iu
const PROTOCOL_RELATIVE_URL_PATTERN = /(?:^|\s)\/\/\S/
const WWW_HOST_PATTERN = /(?:^|[^\p{L}\p{N}_-])www\./iu
const EMAIL_LIKE_PATTERN = /\S@\S/
const IPV4_PATTERN = /(?:^|[^\d.])(?:\d{1,3}\.){3}\d{1,3}(?=$|[^\d.])/u

const TOKEN_SPLIT_PATTERN = /[^\p{L}\p{N}.-]+/u
const MULTI_DOT_SPLIT_PATTERN = /\.{2,}/
const DOMAIN_LABEL_PATTERN = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u
const DOMAIN_TLD_PATTERN = /^(?:xn--[a-z0-9-]{2,59}|[\p{L}]{2,63})$/iu

export const ONBOARDING_TEXT_UNSAFE_MESSAGE =
  'Cannot contain links, domains, email addresses, or control characters.'

export function hasControlOrInvisibleChars(value: string): boolean {
  return CONTROL_OR_INVISIBLE_PATTERN.test(value)
}

function normalizeForLinkCheck(value: string): string {
  return value.normalize('NFKC').replace(UNICODE_DOT_PATTERN, '.')
}

function hasUriScheme(normalized: string): boolean {
  let cursor = normalized.indexOf('://')
  while (cursor !== -1) {
    let start = cursor
    while (start > 0 && /[a-z0-9+.-]/i.test(normalized[start - 1])) {
      start -= 1
    }
    const candidate = normalized.slice(start, cursor)
    if (candidate.length > 0 && URI_SCHEME_NAME_PATTERN.test(candidate)) {
      return true
    }
    cursor = normalized.indexOf('://', cursor + 3)
  }
  return false
}

function hasDomainLikeToken(normalized: string): boolean {
  if (!normalized.includes('.')) return false
  for (const rawToken of normalized.split(TOKEN_SPLIT_PATTERN)) {
    if (!rawToken.includes('.')) continue
    for (const segment of rawToken.split(MULTI_DOT_SPLIT_PATTERN)) {
      const trimmed = segment.replace(/^\.+|\.+$/g, '')
      if (!trimmed.includes('.')) continue
      const labels = trimmed.split('.')
      if (labels.length < 2) continue
      const tld = labels[labels.length - 1]
      if (!DOMAIN_TLD_PATTERN.test(tld)) continue
      if (labels.slice(0, -1).every((label) => DOMAIN_LABEL_PATTERN.test(label))) {
        return true
      }
    }
  }
  return false
}

/**
 * Checks whether user-supplied onboarding profile text (first name, last name,
 * organization name) is free of control/invisible spoofing characters, HTML angle
 * brackets, URLs, bare domains, IPv4 literals, and email addresses that mail
 * clients may auto-link or render as phishing payloads.
 */
export function isSafeOnboardingText(value: string): boolean {
  if (typeof value !== 'string') return false
  if (hasControlOrInvisibleChars(value)) return false
  const trimmed = value.trim()
  if (!trimmed) return false
  if (ANGLE_BRACKET_PATTERN.test(trimmed)) return false

  const normalized = normalizeForLinkCheck(trimmed)
  if (hasUriScheme(normalized)) return false
  if (CLICKABLE_SCHEME_PATTERN.test(normalized)) return false
  if (PROTOCOL_RELATIVE_URL_PATTERN.test(normalized)) return false
  if (WWW_HOST_PATTERN.test(normalized)) return false
  if (EMAIL_LIKE_PATTERN.test(normalized)) return false
  if (IPV4_PATTERN.test(normalized)) return false
  if (hasDomainLikeToken(normalized)) return false

  return true
}

/**
 * Returns the trimmed string when it is safe to embed into outbound onboarding
 * email copy, or `null` when empty or unsafe (for defense-in-depth against
 * legacy/pre-existing rows).
 */
export function sanitizeOnboardingEmailText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  if (!isSafeOnboardingText(value)) return null
  return value.trim()
}
