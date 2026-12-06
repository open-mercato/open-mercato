import { RawQueryFragment } from '@mikro-orm/core'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import {
  encryptWithAesGcm,
  generateDek,
  hashForLookup,
  lookupHashCandidates,
} from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CustomerCompanyProfile, CustomerEntity } from '../../data/entities'
import { findCompaniesByDomains, normalizeDomains } from '../findCompaniesByDomains'
import { MATCH_CANDIDATE_LIMIT } from '../findPeopleByAddresses'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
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

const find = jest.mocked(findWithDecryption)
const warn = jest.mocked(createLogger('customers').child({ component: 'blind-index-lookup' }).warn)
const getEncryptedFieldNames = jest.fn()
const em = {} as EntityManager
const scope = { tenantId: 't-company', organizationId: 'company-org' }
const match = () => findCompaniesByDomains(em, ['@www.example.com'], scope.tenantId, scope.organizationId)
const company = (id: string, domain: string | null, createdAt?: number) => ({
  id: `profile-${id}`,
  entity: { id },
  domain,
  ...(createdAt !== undefined ? { createdAt: new Date(createdAt) } : {}),
})

beforeEach(() => {
  find.mockReset()
  warn.mockClear()
  getEncryptedFieldNames.mockReset()
  jest.mocked(resolveTenantEncryptionService).mockReturnValue({
    getEncryptedFieldNames,
  } as unknown as TenantDataEncryptionService)
})

describe('normalizeDomains', () => {
  it('lowercases, trims, strips a leading @ and www., and dedupes in input order', () => {
    expect(normalizeDomains([' @WWW.Example.com ', 'example.com', 'b.example.com', 'WWW.www.example.com']))
      .toEqual(['example.com', 'b.example.com', 'www.example.com'])
  })

  it('drops invalid inputs and empty domains', () => {
    expect(normalizeDomains([
      null, 1, '', '@', 'site', 'example.', '.com', ' https://example.com ', 'example.com/path',
      'in valid.example', '@@example.com', 'someone@example.com',
    ])).toEqual([])
    expect(normalizeDomains('example.com')).toEqual([])
  })
})

describe('findCompaniesByDomains', () => {
  it('fails closed without an organization or effective inputs', async () => {
    await expect(findCompaniesByDomains(em, ['example.com'], scope.tenantId, null)).resolves.toEqual([])
    await expect(findCompaniesByDomains(em, ['https://example.com'], scope.tenantId, scope.organizationId))
      .resolves.toEqual([])
    expect(find).not.toHaveBeenCalled()
  })

  it.each(['example.com', 'www.example.com', '@example.com', '@www.example.com'])(
    'finds a hashed domain stored as %s and returns the owning entity ID',
    async (stored) => {
      const digest = hashForLookup(stored)
      find.mockImplementation(async (_em, _entity, where) => {
        const predicate = where as { domainHash?: { $in: string[] } }
        return predicate.domainHash?.$in.includes(digest)
          ? [company('owner', ` ${stored.toUpperCase()} `)]
          : []
      })
      await expect(match()).resolves.toEqual([{ id: 'owner', domain: 'example.com' }])
      expect(find).toHaveBeenCalledTimes(1)
      expect(find).toHaveBeenCalledWith(em, CustomerCompanyProfile, {
        ...scope,
        entity: { ...scope, kind: 'company', deletedAt: null },
        domainHash: { $in: expect.arrayContaining(lookupHashCandidates(stored)) },
      }, undefined, scope)
    },
  )

  it('uses a scoped plaintext equality query only for outstanding domains', async () => {
    find
      .mockResolvedValueOnce([company('hash-owner', 'a.example.com')])
      .mockResolvedValueOnce([company('plain-owner', '@www.b.example.com')])
    await expect(findCompaniesByDomains(em, ['b.example.com', 'a.example.com'], scope.tenantId, scope.organizationId))
      .resolves.toEqual([
        { id: 'plain-owner', domain: 'b.example.com' },
        { id: 'hash-owner', domain: 'a.example.com' },
      ])
    expect(find).toHaveBeenCalledTimes(2)
    const [manager, entity, filter, options, decryptScope] = find.mock.calls[1]!
    expect(manager).toBe(em)
    expect(entity).toBe(CustomerCompanyProfile)
    expect(filter).toMatchObject({ ...scope, entity: { ...scope, kind: 'company', deletedAt: null } })
    expect(options).toBeUndefined()
    expect(decryptScope).toEqual(scope)
    const where = filter as Record<symbol, { $in: string[] }>
    const plaintextKey = Object.getOwnPropertySymbols(where)[0]!
    expect(RawQueryFragment.getKnownFragment(plaintextKey)?.sql).toContain('lower(btrim(')
    expect(where[plaintextKey]).toEqual({
      $in: ['b.example.com', 'www.b.example.com', '@b.example.com', '@www.b.example.com'],
    })
  })

  it('removes stale hashes, digest collisions and duplicates through candidate verification', async () => {
    find.mockResolvedValueOnce([
      company('cleared', null),
      company('wrong', 'other.example.com'),
      company('first', '@EXAMPLE.COM'),
      company('duplicate', 'example.com'),
    ])
    await expect(match()).resolves.toEqual([{ id: 'first', domain: 'example.com' }])
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('applies the parent soft-delete and scope predicates on all three reads', async () => {
    find.mockResolvedValue([])
    await expect(match()).resolves.toEqual([])
    expect(find).toHaveBeenCalledTimes(3)
    for (const call of find.mock.calls) {
      expect(call[2]).toMatchObject({
        ...scope,
        entity: { ...scope, kind: 'company', deletedAt: null },
      })
      expect(call[4]).toEqual(scope)
    }
    expect(find.mock.calls[2]?.[3]).toEqual({ limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'DESC' } })
  })

  it('compiles scoped parent joins for both indexed and plaintext queries', async () => {
    const orm = await MikroORM.init({ entities: [CustomerCompanyProfile, CustomerEntity], dbName: 'test' })
    try {
      const queries: string[] = []
      const params: Array<readonly unknown[]> = []
      const older = company('older', '\t @WWW.Example.COM \n')
      find.mockImplementation(async (_em, _entity, where) => {
        const query = orm.em.fork().createQueryBuilder(CustomerCompanyProfile).select('*')
          .where(where as {
            tenantId: string
            organizationId: string
            entity: { tenantId: string; organizationId: string; kind: 'company'; deletedAt: null }
          })
        queries.push(query.getQuery())
        params.push(query.getParams())
        return query.getQuery().includes('lower(btrim(') ? [older] : []
      })
      await expect(match()).resolves.toEqual([{ id: 'older', domain: 'example.com' }])
      expect(queries).toHaveLength(2)
      expect(queries[0]).toContain('"c0"."domain_hash" in')
      expect(queries[1]).toContain('lower(btrim(c0."domain",')
      expect(queries[1]).toContain(' in (?, ?, ?, ?)')
      expect(params[1]).toEqual(expect.arrayContaining(['example.com', '@www.example.com']))
      for (const query of queries) {
        expect(query).toContain('join "customer_entities" as "c1" on "c0"."entity_id" = "c1"."id"')
        expect(query).toContain('"c0"."tenant_id" = ?')
        expect(query).toContain('"c0"."organization_id" = ?')
        expect(query).toContain('"c1"."tenant_id" = ?')
        expect(query).toContain('"c1"."organization_id" = ?')
        expect(query).toContain('"c1"."kind" = ?')
        expect(query).toContain('"c1"."deleted_at" is null')
      }
    } finally {
      await orm.close(true)
    }
  })

  it('verifies domains recovered from the bounded fallback scan', async () => {
    find.mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([company('recovered', ' WWW.EXAMPLE.COM ')])
    await expect(match()).resolves.toEqual([{ id: 'recovered', domain: 'example.com' }])
    expect(find).toHaveBeenCalledTimes(3)
    expect(warn).not.toHaveBeenCalled()
  })

  it('never matches a candidate still holding ciphertext', async () => {
    const ciphertext = encryptWithAesGcm('example.com', generateDek()).value
    find.mockResolvedValueOnce([company('unreadable', ciphertext)]).mockResolvedValue([])
    await expect(match()).resolves.toEqual([])
    expect(find).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be decrypted'), {
      ...scope, entityId: 'customers:customer_company_profile', column: 'domain', reason: 'undecryptable', count: 1,
    })
  })
})

describe('findCompaniesByDomains options', () => {
  type StoredCompany = {
    id: string
    domain: string | null
    hashed: boolean
    createdAt: number
    organizationId?: string
    deleted?: boolean
  }

  function useStore(stored: StoredCompany[], encrypted: boolean) {
    find.mockImplementation(async (_em, _entity, filter, options) => {
      const where = filter as {
        organizationId: string
        domainHash?: { $in: string[] }
        [fragment: symbol]: { $in: string[] }
      }
      const findOptions = options as { limit?: number; orderBy?: { createdAt?: string } } | undefined
      let rows = stored.filter((row) => (row.organizationId ?? scope.organizationId) === where.organizationId && !row.deleted)
      const plaintextKey = Object.getOwnPropertySymbols(where)[0]
      if (where.domainHash) {
        const hashes = where.domainHash.$in
        rows = rows.filter((row) => row.hashed && row.domain && hashes.includes(hashForLookup(row.domain.trim().toLowerCase())))
      } else if (plaintextKey !== undefined) {
        const values = where[plaintextKey].$in
        rows = encrypted ? [] : rows.filter((row) => row.domain && values.includes(row.domain.trim().toLowerCase()))
      }
      const direction = findOptions?.orderBy?.createdAt
      if (direction === 'ASC') rows = [...rows].sort((left, right) => left.createdAt - right.createdAt)
      if (direction === 'DESC') rows = [...rows].sort((left, right) => right.createdAt - left.createdAt)
      if (findOptions?.limit) rows = rows.slice(0, findOptions.limit)
      return rows.map((row) => company(row.id, row.domain, row.createdAt))
    })
  }

  it('finds a hashed www. company for the bare domain with the fallback skipped (encrypted tenant)', async () => {
    useStore([{ id: 'acme', domain: 'www.acme.com', hashed: true, createdAt: 1 }], true)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, { fallback: 'skip' }))
      .resolves.toEqual([{ id: 'acme', domain: 'acme.com' }])
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('finds a plaintext www. company for the bare domain with the fallback skipped', async () => {
    useStore([{ id: 'acme', domain: 'WWW.Acme.com', hashed: false, createdAt: 1 }], false)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, {
      fallback: 'skip', allMatches: true,
    })).resolves.toEqual([{ id: 'acme', domain: 'acme.com' }])
    expect(find).toHaveBeenCalledTimes(2)
  })

  it('never runs the bounded scan when the fallback is skipped', async () => {
    useStore([{ id: 'unhashed', domain: 'acme.com', hashed: false, createdAt: 1 }], true)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, { fallback: 'skip' }))
      .resolves.toEqual([])
    expect(find).toHaveBeenCalledTimes(2)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId))
      .resolves.toEqual([{ id: 'unhashed', domain: 'acme.com' }])
  })

  it('returns every company on a domain oldest first, capped per domain, through the hash arm', async () => {
    useStore([
      ...Array.from({ length: 7 }, (_, index) => ({
        id: `acme-${index}`,
        domain: index % 2 === 0 ? 'www.acme.com' : 'acme.com',
        hashed: true,
        createdAt: 100 - index,
      })),
      { id: 'other', domain: 'other.com', hashed: true, createdAt: 1 },
      { id: 'deleted', domain: 'acme.com', hashed: true, createdAt: 0, deleted: true },
      { id: 'foreign', domain: 'acme.com', hashed: true, createdAt: 0, organizationId: 'other-org' },
    ], true)
    const result = await findCompaniesByDomains(em, ['acme.com', 'other.com'], scope.tenantId, scope.organizationId, {
      allMatches: true, fallback: 'skip',
    })
    expect(result).toEqual([
      { id: 'acme-6', domain: 'acme.com' },
      { id: 'acme-5', domain: 'acme.com' },
      { id: 'acme-4', domain: 'acme.com' },
      { id: 'acme-3', domain: 'acme.com' },
      { id: 'acme-2', domain: 'acme.com' },
      { id: 'other', domain: 'other.com' },
    ])
    expect(find).toHaveBeenCalledTimes(2)
  })

  it('runs both indexed arms with allMatches and merges a hashed and a plaintext company oldest first', async () => {
    useStore([
      { id: 'hashed-newer', domain: 'acme.com', hashed: true, createdAt: 20 },
      { id: 'plain-older', domain: 'www.acme.com', hashed: false, createdAt: 10 },
    ], false)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, {
      allMatches: true, fallback: 'skip',
    })).resolves.toEqual([
      { id: 'plain-older', domain: 'acme.com' },
      { id: 'hashed-newer', domain: 'acme.com' },
    ])
    expect(find).toHaveBeenCalledTimes(2)
  })

  it('caps each indexed arm oldest first with allMatches and warns when the cap is hit', async () => {
    useStore(Array.from({ length: MATCH_CANDIDATE_LIMIT + 5 }, (_, index) => ({
      id: `acme-${String(index).padStart(4, '0')}`, domain: 'acme.com', hashed: true, createdAt: index,
    })), false)
    const result = await findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, {
      allMatches: true, fallback: 'skip',
    })
    expect(result.map((row) => row.id)).toEqual(['acme-0000', 'acme-0001', 'acme-0002', 'acme-0003', 'acme-0004'])
    for (const call of find.mock.calls) {
      expect(call[3]).toEqual({ limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'ASC', id: 'ASC' } })
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('candidate cap'), expect.objectContaining({
      reason: 'matchLimit', column: 'domain',
    }))
  })

  it('keeps the short-circuit without allMatches: no plaintext query once the hash arm resolved every input', async () => {
    useStore([
      { id: 'hashed-newer', domain: 'acme.com', hashed: true, createdAt: 20 },
      { id: 'plain-older', domain: 'acme.com', hashed: false, createdAt: 10 },
    ], false)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, { fallback: 'skip' }))
      .resolves.toEqual([{ id: 'hashed-newer', domain: 'acme.com' }])
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('honours limitPerDomain', async () => {
    useStore(Array.from({ length: 4 }, (_, index) => ({
      id: `acme-${index}`, domain: 'acme.com', hashed: false, createdAt: index,
    })), false)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, {
      allMatches: true, limitPerDomain: 2,
    })).resolves.toEqual([{ id: 'acme-0', domain: 'acme.com' }, { id: 'acme-1', domain: 'acme.com' }])
  })

  it('keeps all fallback matches oldest first within the newest window', async () => {
    useStore([
      { id: 'newest', domain: 'acme.com', hashed: false, createdAt: 3 },
      { id: 'oldest', domain: ' @www.acme.com ', hashed: false, createdAt: 1 },
      { id: 'middle', domain: 'ACME.COM', hashed: false, createdAt: 2 },
    ], true)
    await expect(findCompaniesByDomains(em, ['acme.com'], scope.tenantId, scope.organizationId, { allMatches: true }))
      .resolves.toEqual([
        { id: 'oldest', domain: 'acme.com' },
        { id: 'middle', domain: 'acme.com' },
        { id: 'newest', domain: 'acme.com' },
      ])
    expect(find).toHaveBeenCalledTimes(3)
    expect(find.mock.calls[2]?.[3]).toEqual({ limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'DESC' } })
  })
})
