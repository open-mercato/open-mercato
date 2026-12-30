/**
 * Base path support: the app can be served under a path prefix such as `/app`
 * (Next.js `basePath`, configured with `OM_BASE_PATH`). Next.js prefixes
 * `<Link>`, `router.push` and `redirect()` itself; raw strings handed to
 * `fetch`, `window.location`, `EventSource` or a `Location` header must go
 * through {@link withBasePath}.
 *
 * `next.config` copies `OM_BASE_PATH` into `NEXT_PUBLIC_OM_BASE_PATH` so the
 * value is inlined into browser bundles at build time.
 */

const BASE_PATH_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/

export function normalizeBasePath(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '/') return ''
  const segments = trimmed.split('/').filter((segment) => segment.length > 0)
  if (!segments.length) return ''
  if (!segments.every((segment) => BASE_PATH_SEGMENT_RE.test(segment) && segment !== '.' && segment !== '..')) return ''
  return `/${segments.join('/')}`
}

export function getBasePath(): string {
  return normalizeBasePath(process.env.NEXT_PUBLIC_OM_BASE_PATH ?? process.env.OM_BASE_PATH)
}

function hasBasePathPrefix(path: string, basePath: string): boolean {
  if (path === basePath) return true
  const next = path.charAt(basePath.length)
  return path.startsWith(basePath) && (next === '/' || next === '?' || next === '#')
}

/**
 * Prefixes an app-relative path (`/api/...`, `/backend/...`) with the base path.
 * Absolute URLs, protocol-relative URLs, relative paths and paths that already
 * carry the prefix are returned unchanged, so the helper is idempotent.
 */
export function withBasePath(path: string, basePath: string = getBasePath()): string {
  const normalizedBase = normalizeBasePath(basePath)
  if (!normalizedBase || typeof path !== 'string') return path
  if (!path.startsWith('/') || path.startsWith('//')) return path
  if (hasBasePathPrefix(path, normalizedBase)) return path
  if (path === '/') return normalizedBase
  if (path.startsWith('/?') || path.startsWith('/#')) return `${normalizedBase}${path.slice(1)}`
  return `${normalizedBase}${path}`
}

/** Removes the base path prefix from a browser pathname, returning an app-relative path. */
export function stripBasePath(pathname: string, basePath: string = getBasePath()): string {
  const normalizedBase = normalizeBasePath(basePath)
  if (!normalizedBase || typeof pathname !== 'string') return pathname
  if (!hasBasePathPrefix(pathname, normalizedBase)) return pathname
  const rest = pathname.slice(normalizedBase.length)
  if (!rest) return '/'
  if (rest.startsWith('//') || rest.startsWith('/\\')) return pathname
  return rest.startsWith('/') ? rest : `/${rest}`
}
