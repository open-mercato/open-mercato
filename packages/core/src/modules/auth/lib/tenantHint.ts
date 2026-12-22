/**
 * Tenant continuity hints for unauthenticated auth navigation.
 *
 * The `tenant` query parameter carries the selected tenant between auth pages.
 * The login page uses it for branding and auth routes use it to scope lookups.
 * Reset and invitation email links and completed-reset redirects must derive
 * their tenant hint from the server-resolved user.
 */

const TENANT_HINT_PARAM = 'tenant'

export type TenantHintSource = string | null | undefined

function normalizeTenantHint(tenantId: TenantHintSource): string | null {
  const value = tenantId?.trim()
  return value ? value : null
}

/**
 * Adds the tenant hint to an absolute URL (password reset and invitation email
 * links). Returns the URL unchanged for tenantless users or an unparsable URL,
 * so a hint can never cost a user their working link.
 */
export function withTenantHintUrl(url: string, tenantId: TenantHintSource): string {
  const tenant = normalizeTenantHint(tenantId)
  if (!tenant) return url
  try {
    const parsed = new URL(url)
    parsed.searchParams.set(TENANT_HINT_PARAM, tenant)
    return parsed.toString()
  } catch {
    return url
  }
}

/**
 * Adds the tenant hint to an app-relative auth path. Returns the path unchanged
 * when no tenant is selected. Encoding and replace-don't-duplicate semantics match
 * {@link withTenantHintUrl}.
 */
export function withTenantHintPath(path: string, tenantId: TenantHintSource): string {
  const tenant = normalizeTenantHint(tenantId)
  if (!tenant) return path
  const [pathname, existingQuery = ''] = path.split('?')
  const params = new URLSearchParams(existingQuery)
  params.set(TENANT_HINT_PARAM, tenant)
  return `${pathname}?${params.toString()}`
}
