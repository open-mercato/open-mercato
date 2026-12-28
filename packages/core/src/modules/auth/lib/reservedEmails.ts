const UUID_LOCAL_DOMAIN_PATTERN = /^(?:.+\.)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local$/i
const RESERVED_AGENT_DOMAIN = 'agent.internal'

function normalizeDomainForReservation(rawDomain: string): string {
  return rawDomain.trim().toLowerCase().replace(/\.+$/, '')
}

/**
 * True when `domain` belongs to a reserved internal principal namespace that no
 * interactive/human account or external SSO configuration may claim:
 *
 * - `agent.internal` and any subdomain (`*.agent.internal`) — execution & AI principals
 * - `<uuid>.local` (and subdomains) — per-tenant system-user namespace (`system+communication_channels@<tenantId>.local`)
 * - `<tenantId>.local` (and subdomains) — exact match for the supplied tenant id (covers non-UUID ids in tests)
 */
export function isReservedInternalEmailDomain(
  domain: string | null | undefined,
  tenantId?: string | null,
): boolean {
  if (typeof domain !== 'string') return false
  const normalized = normalizeDomainForReservation(domain)
  if (!normalized) return false
  if (normalized === RESERVED_AGENT_DOMAIN || normalized.endsWith(`.${RESERVED_AGENT_DOMAIN}`)) {
    return true
  }
  if (UUID_LOCAL_DOMAIN_PATTERN.test(normalized)) {
    return true
  }
  const normalizedTenant = typeof tenantId === 'string' ? tenantId.trim().toLowerCase() : ''
  if (
    normalizedTenant
    && (normalized === `${normalizedTenant}.local` || normalized.endsWith(`.${normalizedTenant}.local`))
  ) {
    return true
  }
  return false
}

/**
 * True when `email` uses a reserved internal address that human accounts must
 * never be created with or renamed to (via admin CRUD, self-service profile,
 * SCIM provisioning, or SSO sign-in).
 *
 * Refuses:
 * - any address on a reserved internal domain (`*@<tenantId>.local`, `*@<uuid>.local`, `*@agent.internal`, `*@*.agent.internal`)
 * - any `system@*.local` or `system+*@*.local` address (e.g. `system+communication_channels@<anything>.local`)
 */
export function isReservedInternalEmail(
  email: string | null | undefined,
  tenantId?: string | null,
): boolean {
  if (typeof email !== 'string') return false
  const trimmed = email.trim().toLowerCase()
  const atIndex = trimmed.lastIndexOf('@')
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return false
  const localPart = trimmed.slice(0, atIndex)
  const domain = normalizeDomainForReservation(trimmed.slice(atIndex + 1))
  if (!domain) return false
  if (isReservedInternalEmailDomain(domain, tenantId)) {
    return true
  }
  if (domain === 'local' || domain.endsWith('.local')) {
    if (localPart === 'system' || localPart.startsWith('system+')) {
      return true
    }
  }
  return false
}
