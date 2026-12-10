import { normalizeDomains } from './findCompaniesByDomains'

export const DEFAULT_FREE_MAIL_DOMAINS: readonly string[] = Object.freeze([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.co.uk',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'web.de',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'zoho.com',
  'wp.pl',
  'onet.pl',
  'onet.eu',
  'op.pl',
  'o2.pl',
  'interia.pl',
  'interia.eu',
  'poczta.fm',
  'tlen.pl',
  'gazeta.pl',
  'vp.pl',
  't-online.de',
  'freenet.de',
  'outlook.de',
  'hotmail.de',
  'live.de',
  'yahoo.de',
  'yahoo.es',
  'hotmail.es',
  'outlook.es',
  'naver.com',
  'daum.net',
  'hanmail.net',
  'qq.com',
  '163.com',
  '126.com',
])

export const FREE_MAIL_DOMAIN_LIST_LIMIT = 500

const DEFAULT_FREE_MAIL_DOMAIN_SET: ReadonlySet<string> = new Set(DEFAULT_FREE_MAIL_DOMAINS)

export type FreeMailDomainLists = {
  additional: string[]
  excluded: string[]
}

export type FreeMailDomainOverrides = FreeMailDomainLists & {
  updatedAt: string
}

export type FreeMailPolicy = {
  effective: ReadonlySet<string>
}

export type FreeMailDomainListIssue = {
  list: keyof FreeMailDomainLists
  index: number
  code: 'invalid_domain' | 'not_a_default'
}

export function normalizeFreeMailDomain(value: string): string | null {
  const [normalized] = normalizeDomains([value.trim().replace(/\.+$/, '')])
  return normalized ?? null
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function dedupe(values: Iterable<string>): string[] {
  return Array.from(new Set(values))
}

export function validateFreeMailDomainLists(input: FreeMailDomainLists): {
  lists: FreeMailDomainLists
  issues: FreeMailDomainListIssue[]
} {
  const issues: FreeMailDomainListIssue[] = []
  const additional: string[] = []
  const excluded: string[] = []
  input.additional.forEach((entry, index) => {
    const normalized = normalizeFreeMailDomain(entry)
    if (normalized === null) issues.push({ list: 'additional', index, code: 'invalid_domain' })
    else additional.push(normalized)
  })
  input.excluded.forEach((entry, index) => {
    const normalized = normalizeFreeMailDomain(entry)
    if (normalized === null) issues.push({ list: 'excluded', index, code: 'invalid_domain' })
    else if (!DEFAULT_FREE_MAIL_DOMAIN_SET.has(normalized)) issues.push({ list: 'excluded', index, code: 'not_a_default' })
    else excluded.push(normalized)
  })
  return { lists: { additional: dedupe(additional), excluded: dedupe(excluded) }, issues }
}

export function parseFreeMailDomainOverrides(value: unknown): FreeMailDomainOverrides | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const updatedAt = typeof record.updatedAt === 'string' && record.updatedAt.trim().length > 0
    ? record.updatedAt
    : null
  if (!updatedAt) return null
  const additional = dedupe(
    readStringList(record.additional)
      .map(normalizeFreeMailDomain)
      .filter((entry): entry is string => entry !== null),
  )
  const excluded = dedupe(
    readStringList(record.excluded)
      .map(normalizeFreeMailDomain)
      .filter((entry): entry is string => entry !== null && DEFAULT_FREE_MAIL_DOMAIN_SET.has(entry)),
  )
  return { additional, excluded, updatedAt }
}

export function resolveFreeMailPolicy(overrides: FreeMailDomainLists | null | undefined): FreeMailPolicy {
  const effective = new Set<string>(DEFAULT_FREE_MAIL_DOMAINS)
  for (const entry of overrides?.additional ?? []) effective.add(entry)
  for (const entry of overrides?.excluded ?? []) effective.delete(entry)
  return { effective }
}

export function isFreeMailDomain(domain: string, policy: FreeMailPolicy): boolean {
  const normalized = normalizeFreeMailDomain(domain)
  if (normalized === null) return false
  const labels = normalized.split('.')
  for (let start = 0; start < labels.length - 1; start += 1) {
    if (policy.effective.has(labels.slice(start).join('.'))) return true
  }
  return false
}
