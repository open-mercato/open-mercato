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
   * `MatchedCompany[]` folded to the normalized domain, so a domain repeats once per company,
   * oldest owning entity (`customer_entities.created_at` ascending) first, capped by
   * `limitPerDomain`. A domain is resolved by the first arm that finds it; later arms are not
   * consulted for that domain. The statement count is unchanged.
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
  const oldestFirst = allMatches
    ? { orderBy: { entity: { createdAt: 'ASC' as const, id: 'ASC' as const } } }
    : undefined
  const rows = await findBlindIndexMatches(
    em,
    scope,
    { entityId: 'customers:customer_company_profile', column: 'domain' },
    values,
    {
      byHash: (hashes) => findWithDecryption(
        em, CustomerCompanyProfile, { ...where, domainHash: { $in: hashes } }, oldestFirst, scope,
      ),
      byPlaintext: (domains) => findWithDecryption(
        em, CustomerCompanyProfile, { ...where, ...normalizedPlaintextFilter('domain', domains) }, oldestFirst, scope,
      ),
      recent: async () => allMatches
        ? (await findWithDecryption(em, CustomerCompanyProfile, where, {
          limit: MATCH_CANDIDATE_LIMIT,
          orderBy: { entity: { createdAt: 'DESC', id: 'DESC' } },
        }, scope)).reverse()
        : findWithDecryption(em, CustomerCompanyProfile, where, {
          limit: MATCH_CANDIDATE_LIMIT,
          orderBy: { createdAt: 'DESC' },
        }, scope),
      id: (row) => row.entity.id,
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
