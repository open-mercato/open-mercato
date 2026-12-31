/**
 * Embedded layout mode: a per-browser-session flag (cookie) that tells the
 * backend shell to hide global chrome when the backoffice runs inside a host
 * application (for example a same-origin iframe driving a guided tour).
 *
 * The flag is a presentation hint only. It never grants or removes access.
 */
export const EMBEDDED_MODE_COOKIE = 'om_embedded'
export const EMBEDDED_MODE_QUERY_PARAM = 'embed'

export type EmbeddedModeCookieOptions = {
  path: string
  sameSite: 'lax'
  httpOnly: boolean
  secure: boolean
}

export function buildEmbeddedModeCookieOptions(): EmbeddedModeCookieOptions {
  return {
    path: '/',
    sameSite: 'lax',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
  }
}

export function isEmbeddedModeCookieValue(value: string | null | undefined): boolean {
  return value === '1'
}

/**
 * Reads the `?embed=` toggle. Returns `true` to enable, `false` to disable and
 * `null` when the parameter is absent or not a recognised token.
 */
export function parseEmbeddedModeToggle(raw: string | null | undefined): boolean | null {
  if (raw == null) return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes') return true
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') return false
  return null
}

/**
 * Returns a `Cookie` request header with `name` set to `value` (or removed when
 * `value` is `null`) so the current request renders with the toggled mode
 * before the browser has stored the response cookie.
 */
export function rewriteCookieHeader(header: string | null | undefined, name: string, value: string | null): string {
  const kept = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.split('=')[0]?.trim() !== name)
  if (value !== null) kept.push(`${name}=${value}`)
  return kept.join('; ')
}
