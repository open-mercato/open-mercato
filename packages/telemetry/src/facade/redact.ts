import type { Attributes } from '../types'

/**
 * Active redaction backstop for telemetry (Privacy section of the telemetry spec).
 *
 * Defense-in-depth over the don't-emit posture: callers are expected not to put
 * PII or secrets into errors/logs, but error messages and stack frames can still
 * pick them up a layer down (e.g. `Error: no user for jan.kowalski@example.com`,
 * or a dumped `Authorization: Bearer …` header). This scrubs the highest-signal
 * identifiers — email addresses, auth tokens, bare JWTs, and `omk_` API keys —
 * from any text that ships to the backend, without touching opaque UUIDs/ids
 * (which we keep).
 *
 * Deliberately conservative (emails + auth tokens) to preserve debuggability;
 * extend the pattern set here if a new leak vector is found.
 */
// Bound every component both to match the practical limits from RFC 5321 and
// to keep scanning time linear for hostile strings with long runs of email
// punctuation (CodeQL js/polynomial-redos).
const EMAIL_RE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}/gi
// `authorization: <value>` / `cookie: <value>` header dumps embedded in free text.
// The value runs to the next separator (`;`/`,`/`}`) or newline, so it swallows a
// `Bearer <token>` value in one pass (before the standalone-scheme rule below).
const SECRET_HEADER_RE = /\b(authorization|proxy-authorization|cookie|set-cookie)(\s*[:=]\s*)([^\n;,}]+)/gi
// `Bearer <token>` / `Basic <base64>` / `ApiKey <key>` standing alone in free text (message or stack).
const AUTH_SCHEME_RE = /\b(Bearer|Basic|ApiKey)\s+[A-Za-z0-9._~+/=-]+/gi
// Bare JWT (`header.payload.signature`, base64url segments with `eyJ` JSON header).
// Bounded lengths keep scanning time linear for hostile strings (CodeQL js/polynomial-redos).
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,512}\.[A-Za-z0-9_-]{3,8192}\.[A-Za-z0-9_-]{8,1024}/g
// Open Mercato API keys (`omk_<8hex>.<48hex>`, generated in api_keys/services/apiKeyService.ts).
const OMK_API_KEY_RE = /\bomk_[0-9a-f]{8}\.[0-9a-f]{48}\b/gi
const WHITESPACE_RE = /\s/

export function redactPii(text: string): string {
  // Shortest possible match across all 5 patterns is a 6-char email (`a@b.cd`).
  if (text.length < 6) return text
  let out = text
  const hasDot = out.indexOf('.') !== -1
  if (hasDot && out.indexOf('@') !== -1) {
    out = out.replace(EMAIL_RE, '[redacted-email]')
  }
  if (out.length >= 8 && (out.indexOf(':') !== -1 || out.indexOf('=') !== -1)) {
    out = out.replace(SECRET_HEADER_RE, (_match, name: string, separator: string) => `${name}${separator}[redacted]`)
  }
  if (out.length >= 7 && WHITESPACE_RE.test(out)) {
    out = out.replace(AUTH_SCHEME_RE, (_match, scheme: string) => `${scheme} [redacted]`)
  }
  if (hasDot && out.length >= 20 && out.indexOf('eyJ') !== -1) {
    out = out.replace(JWT_RE, '[redacted]')
  }
  if (hasDot && out.length >= 61 && out.indexOf('_') !== -1) {
    out = out.replace(OMK_API_KEY_RE, '[redacted]')
  }
  return out
}

const UUID_PATH_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const URL_ATTRIBUTE_KEYS = new Set(['http.target', 'http.url', 'url.full', 'url.path'])
const QUOTE_ACCEPTANCE_ROUTE_PREFIXES = [['quote'], ['api', 'sales', 'quotes', 'public']]

function redactQuery(query: string): string {
  return query.split('&').map((parameter) => {
    const separator = parameter.indexOf('=')
    return separator < 0 ? parameter : `${parameter.slice(0, separator)}=[redacted]`
  }).join('&')
}

function decodePathSegment(segment: string): string {
  return segment.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )
}

function redactPathSegment(segment: string, isQuoteCredential: boolean): string {
  if (/%(?![0-9a-f]{2})/i.test(segment)) return '[redacted]'
  const decoded = decodePathSegment(segment)
  return /^[A-Za-z0-9_-]{32,}$/.test(decoded) && (isQuoteCredential || !UUID_PATH_SEGMENT_RE.test(decoded))
    ? '[redacted]'
    : segment
}

export function redactUrl(url: string): string {
  const fragmentIndex = url.indexOf('#')
  const withoutFragment = fragmentIndex < 0 ? url : url.slice(0, fragmentIndex)
  const queryIndex = withoutFragment.indexOf('?')
  const path = queryIndex < 0 ? withoutFragment : withoutFragment.slice(0, queryIndex)
  const authority = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/]*/i.exec(path)?.[0] ?? ''
  const userInfoEnd = authority.lastIndexOf('@')
  const redactedAuthority = userInfoEnd < 0
    ? authority
    : `${authority.slice(0, authority.indexOf('//') + 2)}${authority.slice(userInfoEnd + 1)}`
  const segments = path.slice(authority.length).split('/')
  const routeStart = segments[0] === '' ? 1 : 0
  const quoteRoute = QUOTE_ACCEPTANCE_ROUTE_PREFIXES.find((prefix) =>
    prefix.every((segment, index) => decodePathSegment(segments[routeStart + index] ?? '') === segment),
  )
  const quoteCredentialIndex = quoteRoute ? routeStart + quoteRoute.length : -1
  const redactedPath = segments.map((segment, index) =>
    redactPathSegment(segment, index === quoteCredentialIndex),
  ).join('/')
  const query = queryIndex < 0 ? '' : `?${redactQuery(withoutFragment.slice(queryIndex + 1))}`
  const fragment = fragmentIndex < 0 ? '' : '#[redacted]'
  return `${redactedAuthority}${redactedPath}${query}${fragment}`
}

export function redactSpanName(name: string): string {
  return redactPii(name.split(/(\s+)/).map((part) =>
    part.startsWith('/') || /^[a-z][a-z0-9+.-]{0,31}:\/\//i.test(part) ? redactUrl(part) : part,
  ).join(''))
}

// Attribute KEYS whose value is a secret regardless of content. Intentionally
// specific enough not to clobber benign fields like `token_count`,
// `idempotency_key`, or `cache_key`, while still masking the exact key `token`.
const SECRET_KEY_RE =
  /(authorization|cookie|password|passwd|\bpwd\b|secret|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|csrf[-_]?token|reset[-_]?token|^token$|\bbearer\b|private[-_]?key|signing[-_]?key|encryption[-_]?key|credential)/i

/**
 * Redact a telemetry attribute bag before it ships: a value under a secret-looking
 * KEY (`authorization`, `set-cookie`, `client_secret`, `x-api-key`, …) is masked
 * wholesale; other string values still pass through `redactPii` so an inline email
 * or auth token is caught too. Non-string values are left as-is.
 */
export function redactAttributes(attributes: Attributes): Attributes {
  const result: Attributes = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (SECRET_KEY_RE.test(key)) result[key] = '[redacted]'
    else if (typeof value === 'string') {
      const cleaned = key === 'next.span_name'
        ? redactSpanName(value)
        : key === 'url.query' ? redactQuery(value) : URL_ATTRIBUTE_KEYS.has(key) ? redactUrl(value) : value
      result[key] = redactPii(cleaned)
    }
    else result[key] = value
  }
  return result
}
