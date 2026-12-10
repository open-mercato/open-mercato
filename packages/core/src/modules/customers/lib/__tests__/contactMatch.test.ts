import { RawQueryFragment } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CustomerCompanyProfile, CustomerEntity, CustomerSettings } from '../../data/entities'
import {
  createCustomerContactMatchService,
  normalizeStoredCompanyDomain,
  type ContactMatchScope,
  type CustomerContactMatchService,
} from '../contactMatch'
import { MATCH_CANDIDATE_LIMIT } from '../findBlindIndexMatches'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const warn = jest.fn()
  return {
    ...jest.requireActual('@open-mercato/shared/lib/logger'),
    createLogger: () => ({ child: () => ({ warn }) }),
  }
})

type StoredPerson = {
  id: string
  email: string | null
  displayName?: string
  source?: string | null
  hashed?: boolean
  createdAt: number
  organizationId?: string
  deleted?: boolean
}

type StoredCompany = {
  id: string
  domain: string | null
  displayName?: string
  hashed?: boolean
  createdAt: number
  organizationId?: string
  deleted?: boolean
}

type Store = {
  people: StoredPerson[]
  companies: StoredCompany[]
  encrypted: boolean
  overrides: Record<string, unknown> | null
}

type CallLabel =
  | 'settings'
  | 'people.hash'
  | 'people.plain'
  | 'people.window'
  | 'companies.hash'
  | 'companies.plain'
  | 'companies.window'
  | 'entities.byId'

type EntityWhere = {
  tenantId: string
  organizationId: string
  kind?: string
  deletedAt?: null
  id?: { $in: string[] }
  primaryEmailHash?: { $in: string[] }
  domainHash?: { $in: string[] }
  entity?: { tenantId: string; organizationId: string; kind: string; deletedAt: null }
  [fragment: symbol]: { $in: string[] }
}

type FindOptionsShape = {
  limit?: number
  orderBy?: { createdAt?: string; entity?: { createdAt: string } }
}

const find = jest.mocked(findWithDecryption)
const findOne = jest.mocked(findOneWithDecryption)
const warn = jest.mocked(createLogger('customers').child({ component: 'blind-index-lookup' }).warn)
const getEncryptedFieldNames = jest.fn()
const scope: ContactMatchScope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const TIME_ORIGIN = Date.UTC(2026, 0, 1)

let store: Store
let calls: CallLabel[]
let seenEms: Set<unknown>

const forkedEm = { label: 'forked' } as unknown as EntityManager
const rootEm = { fork: jest.fn(() => forkedEm) } as unknown as EntityManager
const ENCRYPTED_FIELDS = ['primary_email', 'domain']

function hashOf(value: string | null): string | null {
  return value === null ? null : hashForLookup(value.trim().toLowerCase())
}

function plaintextValues(where: EntityWhere): string[] | null {
  const key = Object.getOwnPropertySymbols(where).find((symbol) =>
    RawQueryFragment.getKnownFragment(symbol)?.sql.includes('lower(btrim('),
  )
  return key === undefined ? null : where[key].$in
}

function sortRows<Row extends { createdAt: number }>(rows: Row[], options: FindOptionsShape | undefined): Row[] {
  const direction = options?.orderBy?.entity?.createdAt ?? options?.orderBy?.createdAt
  let sorted = rows
  if (direction === 'ASC') sorted = [...rows].sort((left, right) => left.createdAt - right.createdAt)
  if (direction === 'DESC') sorted = [...rows].sort((left, right) => right.createdAt - left.createdAt)
  return options?.limit ? sorted.slice(0, options.limit) : sorted
}

function inScope(row: { organizationId?: string; deleted?: boolean }, where: EntityWhere): boolean {
  return where.tenantId === scope.tenantId
    && (row.organizationId ?? scope.organizationId) === where.organizationId
    && !row.deleted
}

function personEntity(row: StoredPerson) {
  return {
    id: row.id,
    kind: 'person',
    displayName: row.displayName ?? `Person ${row.id}`,
    primaryEmail: row.email,
    source: row.source ?? null,
    createdAt: new Date(TIME_ORIGIN + row.createdAt * 1000),
  }
}

function companyEntity(row: StoredCompany) {
  return {
    id: row.id,
    kind: 'company',
    displayName: row.displayName ?? `Company ${row.id}`,
    source: null,
    createdAt: new Date(TIME_ORIGIN + row.createdAt * 1000),
  }
}

function installFakeDatabase() {
  find.mockImplementation(async (em, entity, filter, options, decryptScope) => {
    seenEms.add(em)
    expect(decryptScope).toEqual(scope)
    const where = filter as EntityWhere
    const findOptions = options as FindOptionsShape | undefined
    expect(where.tenantId).toBe(scope.tenantId)
    expect(where.organizationId).toBe(scope.organizationId)
    if (entity === CustomerEntity && where.id) {
      calls.push('entities.byId')
      expect(where.deletedAt).toBeNull()
      const ids = where.id.$in
      return [
        ...store.people.filter((row) => ids.includes(row.id) && inScope(row, where)).map(personEntity),
        ...store.companies.filter((row) => ids.includes(row.id) && inScope(row, where)).map(companyEntity),
      ].filter((row) => !where.kind || row.kind === where.kind)
    }
    if (entity === CustomerEntity) {
      expect(where.kind).toBe('person')
      const people = store.people.filter((row) => inScope(row, where))
      const plaintext = plaintextValues(where)
      if (where.primaryEmailHash) {
        calls.push('people.hash')
        const hashes = where.primaryEmailHash.$in
        return people.filter((row) => row.hashed && hashes.includes(hashOf(row.email) ?? '')).map(personEntity)
      }
      if (plaintext) {
        calls.push('people.plain')
        if (store.encrypted) return []
        return people.filter((row) => row.email && plaintext.includes(row.email.trim().toLowerCase())).map(personEntity)
      }
      calls.push('people.window')
      return sortRows(people, findOptions).map(personEntity)
    }
    if (entity === CustomerCompanyProfile) {
      expect(where.entity).toEqual({ ...scope, kind: 'company', deletedAt: null })
      const companies = store.companies.filter((row) => inScope(row, where))
      const toProfile = (row: StoredCompany) => ({ id: `profile-${row.id}`, entity: { id: row.id }, domain: row.domain })
      const plaintext = plaintextValues(where)
      if (where.domainHash) {
        calls.push('companies.hash')
        const hashes = where.domainHash.$in
        return sortRows(companies.filter((row) => row.hashed && hashes.includes(hashOf(row.domain) ?? '')), findOptions)
          .map(toProfile)
      }
      if (plaintext) {
        calls.push('companies.plain')
        if (store.encrypted) return []
        return sortRows(
          companies.filter((row) => row.domain && plaintext.includes(row.domain.trim().toLowerCase())),
          findOptions,
        ).map(toProfile)
      }
      calls.push('companies.window')
      return sortRows(companies, findOptions).map(toProfile)
    }
    throw new Error(`[internal] unexpected entity ${String(entity)}`)
  })
  findOne.mockImplementation(async (em, entity, filter, _options, decryptScope) => {
    seenEms.add(em)
    expect(entity).toBe(CustomerSettings)
    expect(filter).toEqual(scope)
    expect(decryptScope).toEqual(scope)
    calls.push('settings')
    return store.overrides ? { freeMailDomainOverrides: store.overrides } : null
  })
}

function createService(): CustomerContactMatchService {
  return createCustomerContactMatchService({ resolveEm: () => rootEm })
}

beforeEach(() => {
  store = { people: [], companies: [], encrypted: false, overrides: null }
  calls = []
  seenEms = new Set()
  find.mockReset()
  findOne.mockReset()
  warn.mockClear()
  jest.mocked(rootEm.fork).mockClear()
  getEncryptedFieldNames.mockReset()
  getEncryptedFieldNames.mockResolvedValue([])
  jest.mocked(resolveTenantEncryptionService).mockReturnValue({
    getEncryptedFieldNames,
  } as unknown as TenantDataEncryptionService)
  installFakeDatabase()
})

describe('normalizeStoredCompanyDomain', () => {
  it.each([
    ['https://www.Acme.com/about', 'acme.com'],
    ['//acme.com', 'acme.com'],
    ['http://acme.com:8080/x?y=1', 'acme.com'],
    ['acme.com/', 'acme.com'],
    ['acme.com.', 'acme.com'],
    [' WWW.ACME.COM ', 'acme.com'],
    ['@acme.com', 'acme.com'],
    ['acme.com:443', 'acme.com'],
    ['https://café.fr/kontakt', 'café.fr'],
    ['café.fr', 'café.fr'],
    ['https://xn--caf-dma.fr/', 'xn--caf-dma.fr'],
  ])('normalizes %s to %s', (stored, expected) => {
    expect(normalizeStoredCompanyDomain(stored)).toBe(expected)
  })

  it.each(['', 'acme', 'https://', 'not a domain'])('rejects %p', (stored) => {
    expect(normalizeStoredCompanyDomain(stored)).toBeNull()
  })
})

describe('customerContactMatchService.matchContacts', () => {
  it('marks a contact existing and returns the matched person with its display data', async () => {
    store.people.push({ id: 'p1', email: 'Jan@Acme.com', displayName: 'Jan Kowalski', source: 'manual', createdAt: 5 })
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['JAN@acme.com'] }], scope)
    expect(result).toEqual({
      key: 'c1',
      state: 'existing',
      existingPeople: [{
        entityId: 'p1',
        displayName: 'Jan Kowalski',
        email: 'jan@acme.com',
        source: 'manual',
        createdAt: new Date(TIME_ORIGIN + 5000).toISOString(),
      }],
      company: { type: 'new', domain: 'acme.com' },
    })
  })

  it('excludes free-mail domains using the organization policy overrides', async () => {
    store.overrides = { additional: ['corp-mail.com'], excluded: ['wp.pl'], updatedAt: '2026-01-01T00:00:00.000Z' }
    const results = await createService().matchContacts([
      { key: 'gmail', emails: ['someone@gmail.com'] },
      { key: 'subdomain', emails: ['someone@eu.corp-mail.com'] },
      { key: 'excluded-default', emails: ['someone@wp.pl'] },
    ], scope)
    expect(results.map((result) => result.company)).toEqual([
      { type: 'none', reason: 'free_mail' },
      { type: 'none', reason: 'free_mail' },
      { type: 'new', domain: 'wp.pl' },
    ])
    expect(calls.filter((label) => label === 'settings')).toHaveLength(1)
  })

  it('uses the first business domain when it is not the first email', async () => {
    const [result] = await createService().matchContacts([
      { key: 'c1', emails: ['jan@gmail.com', 'jan@acme.com', 'jan@other.com'] },
    ], scope)
    expect(result.company).toEqual({ type: 'new', domain: 'acme.com' })
  })

  it('considers at most five emails per candidate', async () => {
    store.people.push({ id: 'sixth', email: 'six@acme.com', createdAt: 1 })
    const emails = ['one@gmail.com', 'two@gmail.com', 'three@gmail.com', 'four@gmail.com', 'five@gmail.com', 'six@acme.com']
    const [result] = await createService().matchContacts([{ key: 'c1', emails }], scope)
    expect(result.state).toBe('new')
    expect(result.company).toEqual({ type: 'none', reason: 'free_mail' })
  })

  it('returns several companies on one domain oldest first, capped at five, and drops deleted ones', async () => {
    store.companies.push(
      ...Array.from({ length: 7 }, (_, index) => ({
        id: `acme-${index}`,
        domain: index % 2 === 0 ? 'www.acme.com' : 'acme.com',
        displayName: `Acme ${index}`,
        createdAt: 50 - index,
      })),
      { id: 'acme-deleted', domain: 'acme.com', createdAt: 0, deleted: true },
    )
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result.company).toEqual({
      type: 'existing',
      domain: 'acme.com',
      companies: [6, 5, 4, 3, 2].map((index) => ({ entityId: `acme-${index}`, displayName: `Acme ${index}` })),
    })
  })

  it('suggests a new company when every company on the domain is deleted', async () => {
    store.companies.push({ id: 'gone', domain: 'acme.com', createdAt: 1, deleted: true })
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result.company).toEqual({ type: 'new', domain: 'acme.com' })
  })

  it('never returns another organization’s people or companies', async () => {
    store.people.push({ id: 'foreign-person', email: 'jan@acme.com', createdAt: 1, organizationId: 'org-2' })
    store.companies.push({ id: 'foreign-company', domain: 'acme.com', createdAt: 1, organizationId: 'org-2' })
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result).toEqual({
      key: 'c1',
      state: 'new',
      existingPeople: [],
      company: { type: 'new', domain: 'acme.com' },
    })
    expect(find).toHaveBeenCalled()
  })

  it('returns own_domain for excluded mailbox domains', async () => {
    const results = await createService().matchContacts([
      { key: 'colleague', emails: ['anna@mycorp.com'] },
      { key: 'colleague-personal', emails: ['anna@gmail.com', 'anna@WWW.MyCorp.com'] },
      { key: 'customer', emails: ['jan@acme.com'] },
    ], scope, { excludeDomains: ['@MyCorp.com'] })
    expect(results.map((result) => result.company)).toEqual([
      { type: 'none', reason: 'own_domain' },
      { type: 'none', reason: 'own_domain' },
      { type: 'new', domain: 'acme.com' },
    ])
  })

  it('reports no_email and invalid_domain', async () => {
    const results = await createService().matchContacts([
      { key: 'empty', emails: [] },
      { key: 'garbage', emails: ['not-an-email'] },
      { key: 'local', emails: ['root@localhost'] },
      { key: 'too-long', emails: [`jan@${'a'.repeat(197)}.com`] },
    ], scope)
    expect(results.map((result) => result.company)).toEqual([
      { type: 'none', reason: 'no_email' },
      { type: 'none', reason: 'no_email' },
      { type: 'none', reason: 'invalid_domain' },
      { type: 'none', reason: 'invalid_domain' },
    ])
    expect(calls).toEqual(['settings', 'people.hash', 'people.plain'])
  })

  it('ignores over-long emails and bounds the raw email list before normalizing', async () => {
    store.people.push({ id: 'p1', email: 'jan@acme.com', createdAt: 1 })
    const longEmail = `${'a'.repeat(400)}@acme.com`
    const junk = Array.from({ length: 50 }, (_, index) => `junk${index}@gmail.com`)
    const results = await createService().matchContacts([
      { key: 'long', emails: [longEmail] },
      { key: 'late', emails: [...junk, 'jan@acme.com'] },
      { key: 'dots', emails: [`jan@acme.com${'.'.repeat(300)}`] },
    ], scope)
    expect(results[0]).toEqual({ key: 'long', state: 'new', existingPeople: [], company: { type: 'none', reason: 'no_email' } })
    expect(results[1].state).toBe('new')
    expect(results[2].company).toEqual({ type: 'new', domain: 'acme.com' })
  })

  it('rejects more than 100 candidates', async () => {
    const candidates = Array.from({ length: 101 }, (_, index) => ({ key: `c${index}`, emails: [] }))
    await expect(createService().matchContacts(candidates, scope)).rejects.toThrow('[internal]')
    expect(find).not.toHaveBeenCalled()
  })

  it('requires a full scope', async () => {
    await expect(createService().matchContacts([], { tenantId: 'tenant-1', organizationId: '' }))
      .rejects.toThrow('[internal]')
  })

  it.each([
    ['plaintext tenant', false, false, ['people.hash', 'people.plain', 'companies.hash', 'companies.plain', 'companies.window']],
    ['encrypted tenant with hashes', true, true, ['people.hash', 'companies.hash', 'companies.plain', 'companies.window']],
    ['encrypted tenant without hashes', true, false, ['people.hash', 'people.plain', 'people.window', 'companies.hash', 'companies.plain', 'companies.window']],
  ] as const)('matches on a %s', async (_label, encrypted, hashed, arms) => {
    store.encrypted = encrypted
    store.people.push({ id: 'p1', email: 'jan@acme.com', hashed, createdAt: 2 })
    store.companies.push({ id: 'acme', domain: 'www.acme.com', hashed, createdAt: 1 })
    if (encrypted) getEncryptedFieldNames.mockResolvedValue(ENCRYPTED_FIELDS)
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result.state).toBe('existing')
    expect(result.existingPeople.map((person) => person.entityId)).toEqual(['p1'])
    expect(result.company).toEqual({
      type: 'existing', domain: 'acme.com', companies: [{ entityId: 'acme', displayName: 'Company acme' }],
    })
    expect(calls).toEqual(['settings', ...arms, 'entities.byId'])
    if (encrypted && !hashed) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('lookup-hashes:backfill'), expect.objectContaining({
        reason: 'fallbackMatch', column: 'primary_email',
      }))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('lookup-hashes:backfill'), expect.objectContaining({
        reason: 'fallbackMatch', column: 'domain',
      }))
    } else {
      expect(warn).not.toHaveBeenCalled()
    }
  })

  it('strips every leading www label from the email domain', async () => {
    store.companies.push({ id: 'acme', domain: 'acme.com', hashed: false, createdAt: 1 })
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@www.www.acme.com'] }], scope)
    expect(result.company).toEqual({
      type: 'existing', domain: 'acme.com', companies: [{ entityId: 'acme', displayName: 'Company acme' }],
    })
  })

  it('finds a URL-shaped stored company domain through the session window', async () => {
    store.companies.push({ id: 'acme', domain: 'https://www.Acme.com/about', createdAt: 1 })
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result.company).toEqual({
      type: 'existing', domain: 'acme.com', companies: [{ entityId: 'acme', displayName: 'Company acme' }],
    })
  })

  it('lists an older unhashed company from the window next to a newer hashed one', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockResolvedValue(ENCRYPTED_FIELDS)
    store.companies.push(
      { id: 'acme-new', domain: 'acme.com', hashed: true, createdAt: 20 },
      { id: 'acme-old', domain: 'https://acme.com/', hashed: false, createdAt: 10 },
    )
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result.company).toEqual({
      type: 'existing',
      domain: 'acme.com',
      companies: [
        { entityId: 'acme-old', displayName: 'Company acme-old' },
        { entityId: 'acme-new', displayName: 'Company acme-new' },
      ],
    })
  })

  it('never loads the people window where primary_email is not encrypted', async () => {
    store.people.push({ id: 'p1', email: 'jan@acme.com', createdAt: 1 })
    await createService().matchContacts([{ key: 'c1', emails: ['missing@acme.com'] }], scope)
    expect(calls).not.toContain('people.window')
    expect(calls).toContain('companies.window')
  })

  it('loads the people window when the encryption policy check fails', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockRejectedValue(new Error('policy store down'))
    store.people.push({ id: 'p1', email: 'jan@acme.com', hashed: false, createdAt: 1 })
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }], scope)
    expect(result.existingPeople.map((person) => person.entityId)).toEqual(['p1'])
    expect(calls).toContain('people.window')
  })

  it('keeps one-shot statement counts bounded for a full page', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockResolvedValue(ENCRYPTED_FIELDS)
    const candidates = Array.from({ length: 100 }, (_, index) => ({
      key: `c${index}`,
      emails: [`person${index}@company${index}.com`, `person${index}@gmail.com`],
    }))
    await createService().matchContacts(candidates, scope)
    expect(calls).toEqual([
      'settings',
      'people.hash', 'people.plain', 'people.window',
      'companies.hash', 'companies.plain', 'companies.window',
    ])
  })
})

describe('customerContactMatchService.createMatchSession', () => {
  it('loads each fallback window at most once across matchContacts calls', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockResolvedValue(ENCRYPTED_FIELDS)
    store.people.push(
      { id: 'p1', email: 'one@acme.com', createdAt: 1 },
      { id: 'p2', email: 'two@beta.com', createdAt: 2 },
    )
    store.companies.push(
      { id: 'acme', domain: 'acme.com', createdAt: 1 },
      { id: 'beta', domain: 'beta.com', createdAt: 2 },
    )
    const session = createService().createMatchSession(scope)
    const [first] = await session.matchContacts([{ key: 'c1', emails: ['one@acme.com'] }])
    const [second] = await session.matchContacts([{ key: 'c2', emails: ['two@beta.com'] }])
    expect(first.existingPeople.map((person) => person.entityId)).toEqual(['p1'])
    expect(second.existingPeople.map((person) => person.entityId)).toEqual(['p2'])
    expect(second.company).toEqual({
      type: 'existing', domain: 'beta.com', companies: [{ entityId: 'beta', displayName: 'Company beta' }],
    })
    expect(calls.filter((label) => label === 'people.window')).toHaveLength(1)
    expect(calls.filter((label) => label === 'companies.window')).toHaveLength(1)
    expect(calls.filter((label) => label === 'settings')).toHaveLength(1)
    expect(calls.filter((label) => label === 'people.hash')).toHaveLength(2)
  })

  it('resolves remembered people and companies the lookups cannot see yet', async () => {
    store.encrypted = true
    const session = createService().createMatchSession(scope)
    store.people.push({ id: 'created-person', email: 'new@fresh.com', hashed: false, createdAt: 10 })
    store.companies.push({ id: 'created-company', domain: 'fresh.com', hashed: false, createdAt: 10 })
    session.rememberPerson(' NEW@fresh.com ', 'created-person')
    session.rememberCompany('https://www.fresh.com/', 'created-company')
    const [result] = await session.matchContacts([{ key: 'c1', emails: ['new@fresh.com'] }])
    expect(result).toEqual({
      key: 'c1',
      state: 'existing',
      existingPeople: [expect.objectContaining({ entityId: 'created-person', email: 'new@fresh.com' })],
      company: {
        type: 'existing', domain: 'fresh.com', companies: [{ entityId: 'created-company', displayName: 'Company created-company' }],
      },
    })
  })

  it('does not load the people window when every email was remembered', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockResolvedValue(ENCRYPTED_FIELDS)
    const session = createService().createMatchSession(scope)
    store.people.push({ id: 'created-person', email: 'new@fresh.com', hashed: false, createdAt: 10 })
    session.rememberPerson('new@fresh.com', 'created-person')
    const [result] = await session.matchContacts([{ key: 'c1', emails: ['new@fresh.com'] }])
    expect(result.existingPeople.map((person) => person.entityId)).toEqual(['created-person'])
    expect(calls).not.toContain('people.window')
  })

  it('still consults committed data when a remembered company was deleted', async () => {
    const session = createService().createMatchSession(scope)
    store.companies.push(
      { id: 'remembered', domain: 'fresh.com', createdAt: 10, deleted: true },
      { id: 'committed', domain: 'fresh.com', createdAt: 20 },
    )
    session.rememberCompany('fresh.com', 'remembered')
    const [result] = await session.matchContacts([{ key: 'c1', emails: ['new@fresh.com'] }])
    expect(result.company).toEqual({
      type: 'existing', domain: 'fresh.com', companies: [{ entityId: 'committed', displayName: 'Company committed' }],
    })
  })

  it('reads every matchContacts call through a fresh fork of the source em', async () => {
    store.people.push({ id: 'p1', email: 'jan@acme.com', hashed: false, createdAt: 1 })
    const service = createService()
    const session = service.createMatchSession(scope)
    const [first] = await session.matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }])
    expect(first.state).toBe('existing')
    store.people[0]!.deleted = true
    const [second] = await session.matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }])
    expect(second.state).toBe('new')
    expect(rootEm.fork).toHaveBeenCalledTimes(2)
    expect(Array.from(seenEms)).toEqual([forkedEm])
  })

  it('forks the caller em instead of the root em when one is given', async () => {
    store.people.push({ id: 'p1', email: 'jan@acme.com', hashed: false, createdAt: 1 })
    const callerFork = { label: 'caller-fork' } as unknown as EntityManager
    const callerEm = { label: 'caller', fork: jest.fn(() => callerFork) } as unknown as EntityManager
    await createService().createMatchSession(scope, { em: callerEm }).matchContacts([{ key: 'c1', emails: ['jan@acme.com'] }])
    expect(rootEm.fork).not.toHaveBeenCalled()
    expect(callerEm.fork).toHaveBeenCalledTimes(1)
    expect(Array.from(seenEms)).toEqual([callerFork])
  })
})

describe('customerContactMatchService live-id helpers', () => {
  beforeEach(() => {
    store.people.push(
      { id: 'live', email: null, source: 'ms365', createdAt: 3 },
      { id: 'deleted', email: null, createdAt: 1, deleted: true },
      { id: 'foreign', email: null, createdAt: 1, organizationId: 'org-2' },
    )
    store.companies.push(
      { id: 'company-live', domain: null, createdAt: 1 },
      { id: 'company-deleted', domain: null, createdAt: 1, deleted: true },
    )
  })

  it('filterLivePersonIds keeps live people of the scope only, in one read', async () => {
    await expect(createService().filterLivePersonIds(
      ['deleted', 'live', 'foreign', 'company-live', 'live'], scope,
    )).resolves.toEqual(['live'])
    expect(calls).toEqual(['entities.byId'])
    expect(find.mock.calls[0]?.[2]).toMatchObject({ ...scope, kind: 'person', deletedAt: null })
  })

  it('filterLiveCompanyIds keeps live companies of the scope only, in one read', async () => {
    await expect(createService().filterLiveCompanyIds(['company-deleted', 'company-live', 'live'], scope))
      .resolves.toEqual(['company-live'])
    expect(calls).toEqual(['entities.byId'])
    expect(find.mock.calls[0]?.[2]).toMatchObject({ ...scope, kind: 'company', deletedAt: null })
  })

  it('describePeople returns source and createdAt for live people only', async () => {
    await expect(createService().describePeople(['live', 'deleted', 'foreign'], scope)).resolves.toEqual([
      { entityId: 'live', source: 'ms365', createdAt: new Date(TIME_ORIGIN + 3000).toISOString() },
    ])
  })

  it('skips the database for empty input and honours the caller em', async () => {
    const service = createService()
    await expect(service.filterLivePersonIds([], scope)).resolves.toEqual([])
    await expect(service.filterLiveCompanyIds([], scope)).resolves.toEqual([])
    await expect(service.describePeople([], scope)).resolves.toEqual([])
    expect(find).not.toHaveBeenCalled()
    const callerEm = { label: 'caller' } as unknown as EntityManager
    await service.filterLivePersonIds(['live'], scope, { em: callerEm })
    expect(find.mock.calls[0]?.[0]).toBe(callerEm)
  })
})

describe('window bounds', () => {
  it('warns when the people window is exhausted with unresolved encrypted inputs', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockResolvedValue(['primary_email'])
    store.people.push(...Array.from({ length: MATCH_CANDIDATE_LIMIT }, (_, index) => ({
      id: `filler-${index}`, email: `filler${index}@example.org`, createdAt: index,
    })))
    const [result] = await createService().matchContacts([{ key: 'c1', emails: ['missing@gmail.com'] }], scope)
    expect(result.state).toBe('new')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('exhausted'), expect.objectContaining({
      reason: 'fallbackLimit', column: 'primary_email', count: 1,
    }))
  })

  it('does not count a domain resolved from the session memo as unresolved when the company window is full', async () => {
    store.encrypted = true
    getEncryptedFieldNames.mockResolvedValue(['domain'])
    store.companies.push(...Array.from({ length: MATCH_CANDIDATE_LIMIT }, (_, index) => ({
      id: `filler-${index}`, domain: `filler${index}.example.org`, createdAt: index,
    })))
    const session = createService().createMatchSession(scope)
    session.rememberCompany('fresh.example.com', 'remembered')
    await session.matchContacts([{ key: 'c1', emails: ['new@fresh.example.com'] }])
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'fallbackLimit', column: 'domain' }))
  })
})
