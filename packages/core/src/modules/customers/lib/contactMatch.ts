import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyProfile, CustomerEntity, CustomerSettings } from '../data/entities'
import { MATCH_CANDIDATE_LIMIT, reportFallbackScanOutcome } from './findBlindIndexMatches'
import { findCompaniesByDomains, normalizeDomains } from './findCompaniesByDomains'
import { findPeopleByAddresses, normalizeAddresses } from './findPeopleByAddresses'
import {
  isFreeMailDomain,
  parseFreeMailDomainOverrides,
  resolveFreeMailPolicy,
  type FreeMailPolicy,
} from './freeMailDomains'

export const CONTACT_MATCH_CANDIDATE_LIMIT = 100
export const CONTACT_MATCH_EMAILS_PER_CANDIDATE = 5
export const CONTACT_MATCH_PEOPLE_PER_CANDIDATE = 5
export const CONTACT_MATCH_COMPANIES_PER_DOMAIN = 5

export type ContactMatchScope = { tenantId: string; organizationId: string }

export type MatchCandidate = { key: string; emails: string[] }

export type MatchedExistingPerson = {
  entityId: string
  displayName: string
  email: string
  source: string | null
  createdAt: string
}

export type MatchedExistingCompany = { entityId: string; displayName: string }

export type NoCompanyReason = 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain'

export type CompanySuggestion =
  | { type: 'existing'; domain: string; companies: MatchedExistingCompany[] }
  | { type: 'new'; domain: string }
  | { type: 'none'; reason: NoCompanyReason }

export type MatchResult = {
  key: string
  state: 'new' | 'existing'
  existingPeople: MatchedExistingPerson[]
  company: CompanySuggestion
}

export type ContactMatchSessionOptions = { em?: EntityManager; excludeDomains?: string[] }

export type ContactMatchReadOptions = { em?: EntityManager }

export type PersonDescription = { entityId: string; source: string | null; createdAt: string }

export interface ContactMatchSession {
  matchContacts(candidates: MatchCandidate[]): Promise<MatchResult[]>
  rememberPerson(email: string, entityId: string): void
  rememberCompany(domain: string, entityId: string): void
}

export interface CustomerContactMatchService {
  createMatchSession(scope: ContactMatchScope, options?: ContactMatchSessionOptions): ContactMatchSession
  matchContacts(
    candidates: MatchCandidate[],
    scope: ContactMatchScope,
    options?: ContactMatchSessionOptions,
  ): Promise<MatchResult[]>
  filterLivePersonIds(ids: string[], scope: ContactMatchScope, options?: ContactMatchReadOptions): Promise<string[]>
  describePeople(
    ids: string[],
    scope: ContactMatchScope,
    options?: ContactMatchReadOptions,
  ): Promise<PersonDescription[]>
  filterLiveCompanyIds(ids: string[], scope: ContactMatchScope, options?: ContactMatchReadOptions): Promise<string[]>
}

export type CustomerContactMatchServiceDeps = {
  resolveEm: () => EntityManager
}

type WindowEntry = { id: string; value: string }

type FallbackWindow = { entries: WindowEntry[]; exhausted: boolean; undecryptable: number }

type CandidatePlan = {
  key: string
  emails: string[]
  businessDomain: string | null
  noDomainReason: NoCompanyReason
}

const PERSON_EMAIL_FIELD = { entityId: 'customers:customer_entity', column: 'primary_email' }
const COMPANY_DOMAIN_FIELD = { entityId: 'customers:customer_company_profile', column: 'domain' }
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//

export function normalizeStoredCompanyDomain(value: string): string | null {
  let host = value.trim().toLowerCase()
  if (!host) return null
  if (URL_SCHEME_PATTERN.test(host) || host.startsWith('//')) {
    const candidate = host.startsWith('//') ? `https:${host}` : host
    if (!URL.canParse(candidate)) return null
    host = new URL(candidate).hostname
  } else {
    host = host.split(/[/?#]/, 1)[0] ?? ''
    host = host.replace(/:\d+$/, '')
  }
  host = host.replace(/^@/, '').replace(/[./]+$/, '').replace(/^www\./, '')
  const [normalized] = normalizeDomains([host])
  return normalized ?? null
}

function normalizeEmailDomain(email: string): string | null {
  const domain = email.slice(email.lastIndexOf('@') + 1).replace(/\.+$/, '')
  const [normalized] = normalizeDomains([domain])
  return normalized ?? null
}

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)))
}

function toIsoString(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return new Date(value).toISOString()
  return new Date(0).toISOString()
}

function assertScope(scope: ContactMatchScope): void {
  if (!scope?.tenantId || !scope?.organizationId) {
    throw new Error('[internal] Contact matching requires a tenant and organization scope')
  }
}

function decryptionScope(scope: ContactMatchScope): ContactMatchScope {
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}

async function readLiveEntities(
  em: EntityManager,
  ids: string[],
  scope: ContactMatchScope,
  kind?: 'person' | 'company',
): Promise<CustomerEntity[]> {
  const unique = uniqueIds(ids)
  if (unique.length === 0) return []
  const rows = await findWithDecryption(
    em,
    CustomerEntity,
    {
      id: { $in: unique },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ...(kind ? { kind } : {}),
      deletedAt: null,
    },
    undefined,
    decryptionScope(scope),
  )
  const byId = new Map(rows.map((row) => [row.id, row]))
  return unique.map((id) => byId.get(id)).filter((row): row is CustomerEntity => row !== undefined)
}

function toWindow<Row>(
  rows: Row[],
  id: (row: Row) => string,
  value: (row: Row) => string | null | undefined,
  normalize: (value: string) => string | null,
): FallbackWindow {
  const entries: WindowEntry[] = []
  let undecryptable = 0
  for (const row of rows) {
    const stored = value(row)
    if (stored == null) continue
    if (looksLikeEncryptedPayload(stored)) {
      undecryptable += 1
      continue
    }
    const normalized = normalize(stored)
    if (normalized !== null) entries.push({ id: id(row), value: normalized })
  }
  return { entries, exhausted: rows.length === MATCH_CANDIDATE_LIMIT, undecryptable }
}

function planCandidate(
  key: string,
  emails: string[],
  policy: FreeMailPolicy | null,
  excludedDomains: ReadonlySet<string>,
): CandidatePlan {
  if (emails.length === 0 || policy === null) {
    return { key, emails, businessDomain: null, noDomainReason: 'no_email' }
  }
  const reasons = new Set<NoCompanyReason>()
  for (const email of emails) {
    const domain = normalizeEmailDomain(email)
    if (domain === null) reasons.add('invalid_domain')
    else if (isFreeMailDomain(domain, policy)) reasons.add('free_mail')
    else if (excludedDomains.has(domain)) reasons.add('own_domain')
    else return { key, emails, businessDomain: domain, noDomainReason: 'no_email' }
  }
  const noDomainReason: NoCompanyReason = reasons.has('own_domain')
    ? 'own_domain'
    : reasons.has('free_mail')
      ? 'free_mail'
      : 'invalid_domain'
  return { key, emails, businessDomain: null, noDomainReason }
}

function memoizeOnSuccess<Value>(load: () => Promise<Value>): () => Promise<Value> {
  let pending: Promise<Value> | null = null
  return () => {
    pending ??= load().catch((error: unknown) => {
      pending = null
      throw error
    })
    return pending
  }
}

function createSession(
  resolveEm: () => EntityManager,
  scope: ContactMatchScope,
  options?: ContactMatchSessionOptions,
): ContactMatchSession {
  assertScope(scope)
  const em = options?.em ?? resolveEm().fork()
  const decryptScope = decryptionScope(scope)
  const excludedDomains: ReadonlySet<string> = new Set(normalizeDomains(options?.excludeDomains ?? []))
  const personMemo = new Map<string, string>()
  const companyMemo = new Map<string, string[]>()
  const loadPolicy = memoizeOnSuccess(async () => {
    const settings = await findOneWithDecryption(
      em,
      CustomerSettings,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      undefined,
      decryptScope,
    )
    return resolveFreeMailPolicy(parseFreeMailDomainOverrides(settings?.freeMailDomainOverrides ?? null))
  })

  const loadPeopleWindow = memoizeOnSuccess(async () => {
    const rows = await findWithDecryption(
      em,
      CustomerEntity,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'person', deletedAt: null },
      { limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'DESC' } },
      decryptScope,
    )
    return toWindow(rows, (row) => row.id, (row) => row.primaryEmail, (email) => email.trim().toLowerCase())
  })

  const loadCompanyWindow = memoizeOnSuccess(async () => {
    const rows = await findWithDecryption(
      em,
      CustomerCompanyProfile,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        entity: { tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'company', deletedAt: null },
      },
      { limit: MATCH_CANDIDATE_LIMIT, orderBy: { entity: { createdAt: 'DESC', id: 'DESC' } } },
      decryptScope,
    )
    return toWindow(rows.reverse(), (row) => row.entity.id, (row) => row.domain, normalizeStoredCompanyDomain)
  })

  async function matchPeople(emails: string[]): Promise<Map<string, string>> {
    const resolved = new Map<string, string>()
    const outstanding: string[] = []
    for (const email of emails) {
      const memo = personMemo.get(email)
      if (memo) resolved.set(email, memo)
      else outstanding.push(email)
    }
    if (outstanding.length === 0) return resolved
    const found = await findPeopleByAddresses(em, outstanding, scope.tenantId, scope.organizationId, { fallback: 'skip' })
    for (const { id, email } of found) resolved.set(email, id)
    const unresolved = new Set(outstanding.filter((email) => !resolved.has(email)))
    if (unresolved.size === 0) return resolved
    const window = await loadPeopleWindow()
    const before = unresolved.size
    const claimed = new Set(resolved.values())
    for (const entry of window.entries) {
      if (!unresolved.has(entry.value) || claimed.has(entry.id)) continue
      unresolved.delete(entry.value)
      claimed.add(entry.id)
      resolved.set(entry.value, entry.id)
    }
    await reportFallbackScanOutcome(em, decryptScope, PERSON_EMAIL_FIELD, {
      fallbackMatches: before - unresolved.size,
      exhausted: window.exhausted && unresolved.size > 0,
      unresolved: unresolved.size,
      undecryptable: window.undecryptable,
    })
    return resolved
  }

  async function matchCompanies(domains: string[]): Promise<Map<string, string[]>> {
    const resolved = new Map<string, string[]>()
    const outstanding: string[] = []
    for (const domain of domains) {
      const memo = companyMemo.get(domain)
      if (memo && memo.length > 0) resolved.set(domain, memo.slice(0, CONTACT_MATCH_COMPANIES_PER_DOMAIN))
      else outstanding.push(domain)
    }
    if (outstanding.length === 0) return resolved
    const found = await findCompaniesByDomains(em, outstanding, scope.tenantId, scope.organizationId, {
      allMatches: true,
      limitPerDomain: CONTACT_MATCH_COMPANIES_PER_DOMAIN,
      fallback: 'skip',
    })
    for (const { id, domain } of found) {
      const ids = resolved.get(domain) ?? []
      ids.push(id)
      resolved.set(domain, ids)
    }
    const unresolved = new Set(outstanding.filter((domain) => !resolved.has(domain)))
    if (unresolved.size === 0) return resolved
    const window = await loadCompanyWindow()
    const before = unresolved.size
    const recovered = new Map<string, string[]>()
    for (const entry of window.entries) {
      if (!unresolved.has(entry.value)) continue
      const ids = recovered.get(entry.value) ?? []
      if (ids.length < CONTACT_MATCH_COMPANIES_PER_DOMAIN && !ids.includes(entry.id)) ids.push(entry.id)
      recovered.set(entry.value, ids)
    }
    for (const [domain, ids] of recovered) {
      resolved.set(domain, ids)
      unresolved.delete(domain)
    }
    await reportFallbackScanOutcome(em, decryptScope, COMPANY_DOMAIN_FIELD, {
      fallbackMatches: before - unresolved.size,
      exhausted: window.exhausted && unresolved.size > 0,
      unresolved: unresolved.size,
      undecryptable: window.undecryptable,
    })
    return resolved
  }

  async function matchContacts(candidates: MatchCandidate[]): Promise<MatchResult[]> {
    if (!Array.isArray(candidates)) throw new Error('[internal] Contact match candidates must be an array')
    if (candidates.length > CONTACT_MATCH_CANDIDATE_LIMIT) {
      throw new Error(`[internal] Contact matching accepts at most ${CONTACT_MATCH_CANDIDATE_LIMIT} candidates per call`)
    }
    if (candidates.length === 0) return []
    const normalized = candidates.map((candidate) => ({
      key: candidate.key,
      emails: normalizeAddresses(candidate.emails).slice(0, CONTACT_MATCH_EMAILS_PER_CANDIDATE),
    }))
    const policy = normalized.some((entry) => entry.emails.length > 0) ? await loadPolicy() : null
    const plans = normalized.map((entry) => planCandidate(entry.key, entry.emails, policy, excludedDomains))
    const allEmails = Array.from(new Set(plans.flatMap((plan) => plan.emails)))
    const allDomains = Array.from(new Set(
      plans.map((plan) => plan.businessDomain).filter((domain): domain is string => domain !== null),
    ))
    const people = allEmails.length > 0 ? await matchPeople(allEmails) : new Map<string, string>()
    const companies = allDomains.length > 0 ? await matchCompanies(allDomains) : new Map<string, string[]>()

    const entities = await readLiveEntities(
      em,
      [...people.values(), ...Array.from(companies.values()).flat()],
      scope,
    )
    const livePeople = new Map(entities.filter((row) => row.kind === 'person').map((row) => [row.id, row]))
    const liveCompanies = new Map(entities.filter((row) => row.kind === 'company').map((row) => [row.id, row]))

    return plans.map((plan) => {
      const existingPeople: MatchedExistingPerson[] = []
      const seen = new Set<string>()
      for (const email of plan.emails) {
        const id = people.get(email)
        const person = id ? livePeople.get(id) : undefined
        if (!person || seen.has(person.id)) continue
        seen.add(person.id)
        existingPeople.push({
          entityId: person.id,
          displayName: person.displayName,
          email,
          source: person.source ?? null,
          createdAt: toIsoString(person.createdAt),
        })
        if (existingPeople.length >= CONTACT_MATCH_PEOPLE_PER_CANDIDATE) break
      }
      let company: CompanySuggestion
      if (plan.businessDomain === null) {
        company = { type: 'none', reason: plan.noDomainReason }
      } else {
        const matched = (companies.get(plan.businessDomain) ?? [])
          .map((id) => liveCompanies.get(id))
          .filter((row): row is CustomerEntity => row !== undefined)
          .slice(0, CONTACT_MATCH_COMPANIES_PER_DOMAIN)
          .map((row) => ({ entityId: row.id, displayName: row.displayName }))
        company = matched.length > 0
          ? { type: 'existing', domain: plan.businessDomain, companies: matched }
          : { type: 'new', domain: plan.businessDomain }
      }
      return {
        key: plan.key,
        state: existingPeople.length > 0 ? 'existing' : 'new',
        existingPeople,
        company,
      }
    })
  }

  return {
    matchContacts,
    rememberPerson(email: string, entityId: string): void {
      const [normalized] = normalizeAddresses([email])
      if (!normalized || !entityId || personMemo.has(normalized)) return
      personMemo.set(normalized, entityId)
    },
    rememberCompany(domain: string, entityId: string): void {
      const normalized = normalizeStoredCompanyDomain(domain)
      if (!normalized || !entityId) return
      const ids = companyMemo.get(normalized) ?? []
      if (!ids.includes(entityId)) ids.push(entityId)
      companyMemo.set(normalized, ids)
    },
  }
}

export function createCustomerContactMatchService(deps: CustomerContactMatchServiceDeps): CustomerContactMatchService {
  const readEm = (options?: ContactMatchReadOptions) => options?.em ?? deps.resolveEm().fork()
  return {
    createMatchSession(scope, options) {
      return createSession(deps.resolveEm, scope, options)
    },
    async matchContacts(candidates, scope, options) {
      return createSession(deps.resolveEm, scope, options).matchContacts(candidates)
    },
    async filterLivePersonIds(ids, scope, options) {
      assertScope(scope)
      const rows = await readLiveEntities(readEm(options), ids, scope, 'person')
      return rows.map((row) => row.id)
    },
    async describePeople(ids, scope, options) {
      assertScope(scope)
      const rows = await readLiveEntities(readEm(options), ids, scope, 'person')
      return rows.map((row) => ({ entityId: row.id, source: row.source ?? null, createdAt: toIsoString(row.createdAt) }))
    },
    async filterLiveCompanyIds(ids, scope, options) {
      assertScope(scope)
      const rows = await readLiveEntities(readEm(options), ids, scope, 'company')
      return rows.map((row) => row.id)
    },
  }
}
