import { domainToUnicode } from 'node:url'
import type { EntityManager } from '@mikro-orm/postgresql'
import { looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyProfile, CustomerEntity } from '../data/entities'
import { isEncryptedField, MATCH_CANDIDATE_LIMIT, reportFallbackScanOutcome } from './findBlindIndexMatches'
import { findCompaniesByDomains, normalizeDomains } from './findCompaniesByDomains'
import { findPeopleByAddresses, normalizeAddresses } from './findPeopleByAddresses'
import { readFreeMailDomainOverrides } from './freeMailDomainSettingsStore'
import {
  isFreeMailDomain,
  resolveFreeMailPolicy,
  type FreeMailPolicy,
} from './freeMailDomains'

export const CONTACT_MATCH_CANDIDATE_LIMIT = 100
export const CONTACT_MATCH_EMAILS_PER_CANDIDATE = 5
export const CONTACT_MATCH_PEOPLE_PER_CANDIDATE = 5
export const CONTACT_MATCH_COMPANIES_PER_DOMAIN = 5
export const CONTACT_MATCH_MAX_DOMAIN_LENGTH = 200
export const CONTACT_MATCH_MAX_EMAIL_LENGTH = 320
const RAW_EMAILS_PER_CANDIDATE = CONTACT_MATCH_EMAILS_PER_CANDIDATE * 4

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
const NON_ASCII_PATTERN = /[^\x00-\x7f]/

export function normalizeStoredCompanyDomain(value: string): string | null {
  let host = value.trim().toLowerCase()
  if (!host) return null
  if (URL_SCHEME_PATTERN.test(host) || host.startsWith('//')) {
    const candidate = host.startsWith('//') ? `https:${host}` : host
    if (!URL.canParse(candidate)) return null
    const hostname = new URL(candidate).hostname
    host = NON_ASCII_PATTERN.test(candidate) ? domainToUnicode(hostname) : hostname
  } else {
    host = host.split(/[/?#]/, 1)[0] ?? ''
    host = host.replace(/:\d+$/, '')
  }
  host = host.replace(/^@/, '').replace(/[./]+$/, '').replace(/^www\./, '')
  const [normalized] = normalizeDomains([host])
  return normalized ?? null
}

function normalizeEmailDomain(email: string): string | null {
  const host = email.slice(email.lastIndexOf('@') + 1)
  let end = host.length
  while (end > 0 && host[end - 1] === '.') end -= 1
  const domain = host.slice(0, end).replace(/^(www\.)+/i, '')
  const [normalized] = normalizeDomains([domain])
  if (!normalized || normalized.length > CONTACT_MATCH_MAX_DOMAIN_LENGTH) return null
  return normalized
}

function boundedEmails(emails: unknown): string[] {
  if (!Array.isArray(emails)) return []
  return emails
    .slice(0, RAW_EMAILS_PER_CANDIDATE)
    .filter((email): email is string => typeof email === 'string' && email.length <= CONTACT_MATCH_MAX_EMAIL_LENGTH)
}

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)))
}

function toTime(value: Date | string | null | undefined): number {
  const time = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY
}

function compareOldestFirst(left: CustomerEntity, right: CustomerEntity): number {
  const leftTime = toTime(left.createdAt)
  const rightTime = toTime(right.createdAt)
  if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function appendUnique(target: Map<string, string[]>, key: string, id: string): void {
  const ids = target.get(key) ?? []
  if (!ids.includes(id)) ids.push(id)
  target.set(key, ids)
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

function memoizeOnSuccess<Value>(load: (em: EntityManager) => Promise<Value>): (em: EntityManager) => Promise<Value> {
  let pending: Promise<Value> | null = null
  return (em) => {
    pending ??= load(em).catch((error: unknown) => {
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
  const sourceEm = options?.em ?? resolveEm()
  const decryptScope = decryptionScope(scope)
  const excludedDomains: ReadonlySet<string> = new Set(normalizeDomains(options?.excludeDomains ?? []))
  const personMemo = new Map<string, string>()
  const companyMemo = new Map<string, string[]>()
  const loadPolicy = memoizeOnSuccess(async (em) => resolveFreeMailPolicy(await readFreeMailDomainOverrides(em, scope)))

  const loadPeopleWindow = memoizeOnSuccess(async (em): Promise<FallbackWindow | null> => {
    if (!(await isEncryptedField(em, PERSON_EMAIL_FIELD, decryptScope, { onError: true }))) return null
    const rows = await findWithDecryption(
      em,
      CustomerEntity,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'person', deletedAt: null },
      { limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'DESC' } },
      decryptScope,
    )
    return toWindow(rows, (row) => row.id, (row) => row.primaryEmail, (email) => email.trim().toLowerCase())
  })

  const loadCompanyWindow = memoizeOnSuccess(async (em) => {
    const rows = await findWithDecryption(
      em,
      CustomerCompanyProfile,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        entity: { tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'company', deletedAt: null },
      },
      { limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'DESC' } },
      decryptScope,
    )
    return toWindow(rows, (row) => row.entity.id, (row) => row.domain, normalizeStoredCompanyDomain)
  })

  async function matchPeople(em: EntityManager, emails: string[]): Promise<Map<string, string[]>> {
    const candidates = new Map<string, string[]>()
    for (const email of emails) {
      const memo = personMemo.get(email)
      if (memo) appendUnique(candidates, email, memo)
    }
    const found = await findPeopleByAddresses(em, emails, scope.tenantId, scope.organizationId, { fallback: 'skip' })
    const indexed = new Set<string>()
    for (const { id, email } of found) {
      appendUnique(candidates, email, id)
      indexed.add(email)
    }
    const unresolved = new Set(emails.filter((email) => !indexed.has(email) && !personMemo.has(email)))
    if (unresolved.size === 0) return candidates
    const window = await loadPeopleWindow(em)
    if (window === null) return candidates
    const before = unresolved.size
    for (const entry of window.entries) {
      if (!unresolved.has(entry.value)) continue
      unresolved.delete(entry.value)
      appendUnique(candidates, entry.value, entry.id)
    }
    await reportFallbackScanOutcome(em, decryptScope, PERSON_EMAIL_FIELD, {
      fallbackMatches: before - unresolved.size,
      exhausted: window.exhausted && unresolved.size > 0,
      unresolved: unresolved.size,
      undecryptable: window.undecryptable,
    })
    return candidates
  }

  async function matchCompanies(em: EntityManager, domains: string[]): Promise<Map<string, string[]>> {
    const candidates = new Map<string, string[]>()
    for (const domain of domains) {
      for (const id of companyMemo.get(domain) ?? []) appendUnique(candidates, domain, id)
    }
    const found = await findCompaniesByDomains(em, domains, scope.tenantId, scope.organizationId, {
      allMatches: true,
      limitPerDomain: CONTACT_MATCH_COMPANIES_PER_DOMAIN,
      fallback: 'skip',
    })
    const indexed = new Set<string>()
    for (const { id, domain } of found) {
      appendUnique(candidates, domain, id)
      indexed.add(domain)
    }
    const window = await loadCompanyWindow(em)
    const requested = new Set(domains)
    const recovered = new Set<string>()
    for (const entry of window.entries) {
      if (!requested.has(entry.value)) continue
      appendUnique(candidates, entry.value, entry.id)
      if (!indexed.has(entry.value)) recovered.add(entry.value)
    }
    const unresolved = domains.filter(
      (domain) => !indexed.has(domain) && !recovered.has(domain) && !companyMemo.has(domain),
    ).length
    await reportFallbackScanOutcome(em, decryptScope, COMPANY_DOMAIN_FIELD, {
      fallbackMatches: recovered.size,
      exhausted: window.exhausted && unresolved > 0,
      unresolved,
      undecryptable: window.undecryptable,
    })
    return candidates
  }

  async function matchContacts(candidates: MatchCandidate[]): Promise<MatchResult[]> {
    if (!Array.isArray(candidates)) throw new Error('[internal] Contact match candidates must be an array')
    if (candidates.length > CONTACT_MATCH_CANDIDATE_LIMIT) {
      throw new Error(`[internal] Contact matching accepts at most ${CONTACT_MATCH_CANDIDATE_LIMIT} candidates per call`)
    }
    if (candidates.length === 0) return []
    const em = sourceEm.fork()
    const normalized = candidates.map((candidate) => ({
      key: candidate.key,
      emails: normalizeAddresses(boundedEmails(candidate.emails)).slice(0, CONTACT_MATCH_EMAILS_PER_CANDIDATE),
    }))
    const policy = normalized.some((entry) => entry.emails.length > 0) ? await loadPolicy(em) : null
    const plans = normalized.map((entry) => planCandidate(entry.key, entry.emails, policy, excludedDomains))
    const allEmails = Array.from(new Set(plans.flatMap((plan) => plan.emails)))
    const allDomains = Array.from(new Set(
      plans.map((plan) => plan.businessDomain).filter((domain): domain is string => domain !== null),
    ))
    const people = allEmails.length > 0 ? await matchPeople(em, allEmails) : new Map<string, string[]>()
    const companies = allDomains.length > 0 ? await matchCompanies(em, allDomains) : new Map<string, string[]>()

    const entities = await readLiveEntities(
      em,
      [...Array.from(people.values()).flat(), ...Array.from(companies.values()).flat()],
      scope,
    )
    const livePeople = new Map(entities.filter((row) => row.kind === 'person').map((row) => [row.id, row]))
    const liveCompanies = new Map(entities.filter((row) => row.kind === 'company').map((row) => [row.id, row]))

    return plans.map((plan) => {
      const existingPeople: MatchedExistingPerson[] = []
      const seen = new Set<string>()
      for (const email of plan.emails) {
        const person = (people.get(email) ?? [])
          .map((id) => livePeople.get(id))
          .find((row): row is CustomerEntity => row !== undefined)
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
          .sort(compareOldestFirst)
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
      appendUnique(companyMemo, normalized, entityId)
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
