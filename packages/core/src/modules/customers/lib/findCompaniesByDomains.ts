import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyProfile } from '../data/entities'
import { findBlindIndexMatches, MATCH_CANDIDATE_LIMIT, normalizedPlaintextFilter } from './findBlindIndexMatches'

function normalizeDomain(input: string): string | null {
  const value = input.trim().toLowerCase().replace(/^@/, '').replace(/^www\./, '')
  return /[\s@/:]/.test(value) || !value.slice(1, -1).includes('.') ? null : value
}

export function normalizeDomains(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const domain = normalizeDomain(item)
    if (domain !== null) seen.add(domain)
  }
  return Array.from(seen)
}

export interface MatchedCompany {
  /** The owning customer_entities.id. */
  id: string
  /** The normalized domain. */
  domain: string
}

export const DEFAULT_COMPANY_MATCHES_PER_DOMAIN = 5

export type FindCompaniesByDomainsOptions = {
  /**
   * Keeps every live company per domain instead of the first one. The result is still a flat
   * `MatchedCompany[]` folded to the normalized domain, so a domain repeats once per company.
   * The hash and plaintext arms both run for every domain; their matches are merged by id,
   * ordered by the company profile's `created_at` ascending, and capped by `limitPerDomain`.
   * Each indexed arm reads at most `MATCH_CANDIDATE_LIMIT` rows, oldest first, so a domain
   * shared by more companies lists only the oldest ones. The bounded recent scan still runs
   * only for domains neither indexed arm resolved.
   */
  allMatches?: boolean
  /** Cap per domain when `allMatches` is set. Defaults to `DEFAULT_COMPANY_MATCHES_PER_DOMAIN`. */
  limitPerDomain?: number
  /** `'skip'` disables the bounded recent scan; see `reportFallbackScanOutcome`. */
  fallback?: 'scan' | 'skip'
}

export async function findCompaniesByDomains(
  em: EntityManager,
  domains: string[],
  tenantId: string,
  organizationId: string | null = null,
  options?: FindCompaniesByDomainsOptions,
): Promise<MatchedCompany[]> {
  const values = normalizeDomains(domains)
  if (!organizationId || values.length === 0) return []

  const scope = { tenantId, organizationId }
  const where = { ...scope, entity: { ...scope, kind: 'company' as const, deletedAt: null } }
  const allMatches = options?.allMatches === true
  const indexedArmOptions = allMatches
    ? { limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'ASC' as const, id: 'ASC' as const } }
    : undefined
  const rows = await findBlindIndexMatches(
    em,
    scope,
    { entityId: 'customers:customer_company_profile', column: 'domain' },
    values,
    {
      byHash: (hashes) => findWithDecryption(
        em, CustomerCompanyProfile, { ...where, domainHash: { $in: hashes } }, indexedArmOptions, scope,
      ),
      byPlaintext: (domains) => findWithDecryption(
        em, CustomerCompanyProfile, { ...where, ...normalizedPlaintextFilter('domain', domains) }, indexedArmOptions, scope,
      ),
      recent: () => findWithDecryption(em, CustomerCompanyProfile, where, {
        limit: MATCH_CANDIDATE_LIMIT,
        orderBy: { createdAt: 'DESC' },
      }, scope),
      id: (row) => row.entity.id,
      createdAt: (row) => row.createdAt,
      value: (row) => row.domain,
      normalize: normalizeDomain,
      variants: (domain) => [domain, `www.${domain}`, `@${domain}`, `@www.${domain}`],
    },
    {
      fallback: options?.fallback,
      allMatches,
      limitPerValue: options?.limitPerDomain ?? DEFAULT_COMPANY_MATCHES_PER_DOMAIN,
    },
  )
  return rows.map(({ id, value }) => ({ id, domain: value }))
}
