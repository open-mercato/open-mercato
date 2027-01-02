const VERSIONED_PAGE_SUFFIX = /^-v\d+(?:\/|$)/

/**
 * Whether `pathname` is the page a navigation item (or path prefix) points at, or a page below it.
 *
 * Matches whole path segments, so `/backend/orders` covers `/backend/orders/42` but not the
 * unrelated `/backend/orders-archive`. A `-v<N>` suffix is the one exception: versioned pages such as
 * `/backend/customers/people-v2/<id>` have no navigation item and belong to the unversioned one.
 */
export function isNavPathActive(pathname: string | null | undefined, href: string | null | undefined): boolean {
  if (!pathname || !href) return false
  const base = href.endsWith('/') ? href.slice(0, -1) : href
  if (!pathname.startsWith(base)) return false
  const rest = pathname.slice(base.length)
  return rest === '' || rest.startsWith('/') || VERSIONED_PAGE_SUFFIX.test(rest)
}
