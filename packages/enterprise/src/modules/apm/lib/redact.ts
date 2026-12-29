const URL_LIKE_RE = /(?:[a-z][a-z0-9+.-]{0,31}:)?\/\/(?:[^\s'"<>)}\]]|\[[0-9a-f:.%]+\])+/gi
const AUTH_SCHEME_RE = /\b(Bearer|Basic|ApiKey)\s+[A-Za-z0-9._~+/=-]+/gi
const SECRET_PARAM_RE = /(^|[?&#;,\s])(password|passwd|pwd|token|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|credential)(=)([^&#\s;,]+)/gi

function redactSingleUrl(rawUrl: string): string {
  const fragmentIndex = rawUrl.indexOf('#')
  const withoutFragment = fragmentIndex < 0 ? rawUrl : rawUrl.slice(0, fragmentIndex)
  const rawFragment = fragmentIndex < 0 ? '' : rawUrl.slice(fragmentIndex + 1)

  const queryIndex = withoutFragment.indexOf('?')
  const pathPart = queryIndex < 0 ? withoutFragment : withoutFragment.slice(0, queryIndex)
  const rawQuery = queryIndex < 0 ? '' : withoutFragment.slice(queryIndex + 1)

  const slashSlashIdx = pathPart.indexOf('//')
  if (slashSlashIdx < 0) return rawUrl

  const afterSlashSlash = slashSlashIdx + 2
  const firstPathSlash = pathPart.indexOf('/', afterSlashSlash)
  const authority = firstPathSlash < 0
    ? pathPart.slice(afterSlashSlash)
    : pathPart.slice(afterSlashSlash, firstPathSlash)
  const pathRest = firstPathSlash < 0 ? '' : pathPart.slice(firstPathSlash)

  // Remove the complete user-info prefix through the FINAL `@` so multiple `@`
  // characters, percent-encoded credentials, username-only authorities, and
  // IPv6 host brackets (`[::1]:5433`) are handled cleanly.
  const finalAt = authority.lastIndexOf('@')
  const cleanAuthority = finalAt < 0 ? authority : authority.slice(finalAt + 1)
  const prefix = pathPart.slice(0, afterSlashSlash)

  const cleanQuery = rawQuery
    ? `?${redactKeyValueParams(rawQuery)}`
    : queryIndex >= 0
      ? '?'
      : ''

  const cleanFragment = fragmentIndex < 0
    ? ''
    : rawFragment.length > 0
      ? `#${redactKeyValueParams(rawFragment)}`
      : '#'

  return `${prefix}${cleanAuthority}${pathRest}${cleanQuery}${cleanFragment}`
}

function redactKeyValueParams(input: string): string {
  return input
    .split('&')
    .map((segment) => {
      const eqIndex = segment.indexOf('=')
      if (eqIndex < 0) return segment
      const key = segment.slice(0, eqIndex)
      if (/^(password|passwd|pwd|token|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|client[-_]?secret|credential)$/i.test(key.trim())) {
        return `${key}=[redacted]`
      }
      return segment
    })
    .join('&')
}

export function redactApmUrl(url: string): string {
  if (!url) return url
  return redactSingleUrl(url)
}

export function redactApmText(text: string): string {
  if (!text) return text
  let out = text.replace(URL_LIKE_RE, (match) => redactSingleUrl(match))
  out = out.replace(AUTH_SCHEME_RE, (_match, scheme: string) => `${scheme} [redacted]`)
  out = out.replace(
    SECRET_PARAM_RE,
    (_match, lead: string, key: string, eq: string) => `${lead}${key}${eq}[redacted]`,
  )
  return out
}

export function sanitizeApmError(error: unknown, fallback = 'APM error'): Error {
  if (error instanceof Error) {
    const scrubbed = new Error(redactApmText(error.message || fallback))
    scrubbed.name = error.name || 'Error'
    const errWithCode = error as Error & { code?: unknown }
    if (typeof errWithCode.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(errWithCode.code)) {
      ;(scrubbed as Error & { code?: string }).code = errWithCode.code
    }
    if (typeof error.stack === 'string') {
      scrubbed.stack = redactApmText(error.stack)
    }
    return scrubbed
  }
  const raw = typeof error === 'string' ? error : fallback
  return new Error(redactApmText(raw))
}

export function getSanitizedApmErrorDetail(error: unknown, fallback = 'Storage unavailable'): string {
  if (error instanceof Error) {
    const message = redactApmText(error.message || fallback).trim()
    return message.length > 0 ? message.slice(0, 300) : fallback
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return redactApmText(error.trim()).slice(0, 300)
  }
  return fallback
}
