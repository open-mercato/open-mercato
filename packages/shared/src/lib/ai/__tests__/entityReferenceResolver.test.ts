import type { EntityManager } from '@mikro-orm/postgresql'
import {
  createEntityReferenceResolver,
  isCanonicalUuid,
  resolveReferencePrincipalSubject,
  type ReferenceResolverRbacService,
} from '../entityReferenceResolver'

type Row = Record<string, unknown>
type FindOptions = { fields?: string[] }

jest.mock('../../encryption/find', () => ({
  findWithDecryption: jest.fn(
    async (
      em: { __find: (entity: unknown, where: Row, options?: FindOptions) => Row[] },
      entity: unknown,
      where: Row,
      options?: FindOptions,
    ) => em.__find(entity, where, options),
  ),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const TENANT_B = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const USER_ALLOWED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_DENIED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ID_1 = '10000000-0000-4000-8000-0000000000a1'
const ID_2 = '10000000-0000-4000-8000-0000000000b2'
const ID_DELETED = '10000000-0000-4000-8000-0000000000c3'
const ID_FOREIGN_ORG = '10000000-0000-4000-8000-0000000000d4'
const ID_WRONG_KIND = '10000000-0000-4000-8000-0000000000e5'
const TS_1 = new Date('2026-12-01T10:00:00.000Z')
const TS_2 = new Date('2026-12-02T12:30:00.000Z')

class FakeEntity {}

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null && '$in' in expected) {
    return (expected as { $in: unknown[] }).$in.includes(actual)
  }
  return (actual ?? null) === (expected ?? null)
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) =>
    key === '$or'
      ? (value as Row[]).some((branch) => matchesWhere(row, branch))
      : matchesValue(row[key], value),
  )
}

function createFakeEm(rows: Row[]) {
  const queries: Array<{ entity: unknown; where: Row; options?: FindOptions }> = []
  const em = {
    __find: (entity: unknown, where: Row, options?: FindOptions) => {
      queries.push({ entity, where, options })
      const matched = rows.filter((row) => matchesWhere(row, where))
      const fields = options?.fields
      return fields
        ? matched.map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])))
        : matched
    },
  }
  return { em: em as unknown as EntityManager, queries }
}

function createRbac(allowedSubjects: ReadonlySet<string>): ReferenceResolverRbacService & {
  userHasAllFeatures: jest.Mock
} {
  return {
    userHasAllFeatures: jest.fn(async (subject: string) => allowedSubjects.has(subject)),
  }
}

describe('isCanonicalUuid', () => {
  it('accepts canonical lowercase UUIDs and rejects uppercase or malformed values', () => {
    expect(isCanonicalUuid(ID_1)).toBe(true)
    expect(isCanonicalUuid(ID_1.toUpperCase())).toBe(false)
    expect(isCanonicalUuid('not-a-uuid')).toBe(false)
    expect(isCanonicalUuid('')).toBe(false)
  })
})

describe('resolveReferencePrincipalSubject', () => {
  it('prefers api_key:<id> when apiKeyId is present, falls back to userId, and returns null when absent', () => {
    expect(resolveReferencePrincipalSubject(undefined)).toBeNull()
    expect(resolveReferencePrincipalSubject({ userId: null })).toBeNull()
    expect(resolveReferencePrincipalSubject({ userId: '   ' })).toBeNull()
    expect(resolveReferencePrincipalSubject({ userId: USER_ALLOWED })).toBe(USER_ALLOWED)
    expect(resolveReferencePrincipalSubject({ userId: USER_ALLOWED, apiKeyId: 'key-1' })).toBe('api_key:key-1')
    expect(resolveReferencePrincipalSubject({ userId: null, apiKeyId: 'api_key:key-2' })).toBe('api_key:key-2')
  })
})

describe('createEntityReferenceResolver', () => {
  const baseRows: Row[] = [
    { id: ID_1, code: 'RULE_ONE', kind: 'company', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1, version: 3 },
    { id: ID_2, code: 'RULE_TWO', kind: 'company', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_2, version: 7 },
    { id: ID_DELETED, code: 'RULE_DEL', kind: 'company', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: TS_1, updatedAt: TS_1, version: 1 },
    { id: ID_FOREIGN_ORG, code: 'RULE_ORG_B', kind: 'company', tenantId: TENANT_B, organizationId: ORG_B, deletedAt: null, updatedAt: TS_1, version: 1 },
    { id: ID_WRONG_KIND, code: 'RULE_PERSON', kind: 'person', tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, updatedAt: TS_1, version: 1 },
  ]

  it('rejects construction with empty requiredFeatures', () => {
    const { em } = createFakeEm(baseRows)
    expect(() =>
      createEntityReferenceResolver({
        id: 'test.entity',
        entity: FakeEntity,
        em,
        rbacService: createRbac(new Set([USER_ALLOWED])),
        requiredFeatures: [],
      }),
    ).toThrow('[internal]')
  })

  it('resolves a batch in one query enforcing scope, soft-delete, extraWhere, and version checks', async () => {
    const { em, queries } = createFakeEm(baseRows)
    const rbacService = createRbac(new Set([USER_ALLOWED]))
    const resolver = createEntityReferenceResolver({
      id: 'test.company',
      entity: FakeEntity,
      em,
      rbacService,
      requiredFeatures: ['test.companies.view'],
      extraWhere: { kind: 'company' },
    })

    const result = await resolver.resolve(
      [
        { id: ID_1 },
        { id: ID_2, version: TS_2.toISOString() },
        { id: ID_2, version: TS_1.toISOString() },
        { id: ID_DELETED },
        { id: ID_FOREIGN_ORG },
        { id: ID_WRONG_KIND },
        { id: 'not-a-uuid' },
        { id: ID_1.toUpperCase() },
      ],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_ALLOWED } },
    )

    expect(queries).toHaveLength(1)
    expect(queries[0].where).toEqual({
      tenantId: TENANT_A,
      organizationId: ORG_A,
      deletedAt: null,
      kind: 'company',
      id: { $in: [ID_1, ID_2, ID_DELETED, ID_FOREIGN_ORG, ID_WRONG_KIND] },
    })
    expect(queries[0].options?.fields).toEqual(['id', 'updatedAt'])
    expect(result.get(ID_1)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(result.get(ID_2)).toEqual({ status: 'version_mismatch', currentVersion: TS_2.toISOString() })
    expect(result.get(ID_DELETED)).toEqual({ status: 'not_found' })
    expect(result.get(ID_FOREIGN_ORG)).toEqual({ status: 'not_found' })
    expect(result.get(ID_WRONG_KIND)).toEqual({ status: 'not_found' })
    expect(result.get('not-a-uuid')).toEqual({ status: 'not_found' })
    expect(result.get(ID_1.toUpperCase())).toEqual({ status: 'not_found' })
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      USER_ALLOWED,
      ['test.companies.view'],
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
  })

  it('fails closed as not_found without querying the database when principal is absent or unauthorized', async () => {
    const { em, queries } = createFakeEm(baseRows)
    const rbacService = createRbac(new Set([USER_ALLOWED, 'api_key:key-allowed']))
    const resolver = createEntityReferenceResolver({
      id: 'test.company',
      entity: FakeEntity,
      em,
      rbacService,
      requiredFeatures: ['test.companies.view'],
    })

    const withoutPrincipal = await resolver.resolve(
      [{ id: ID_1, version: TS_1.toISOString() }],
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
    expect(withoutPrincipal.get(ID_1)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)

    const nullUser = await resolver.resolve(
      [{ id: ID_1 }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: null } },
    )
    expect(nullUser.get(ID_1)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)

    const deniedUser = await resolver.resolve(
      [{ id: ID_1, version: 'wrong-version' }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DENIED } },
    )
    expect(deniedUser.get(ID_1)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)

    const deniedKey = await resolver.resolve(
      [{ id: ID_1 }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_ALLOWED, apiKeyId: 'key-denied' } },
    )
    expect(deniedKey.get(ID_1)).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)

    const allowedKey = await resolver.resolve(
      [{ id: ID_1 }],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_DENIED, apiKeyId: 'key-allowed' } },
    )
    expect(allowedKey.get(ID_1)).toEqual({ status: 'exists', version: TS_1.toISOString() })
    expect(queries).toHaveLength(1)
  })

  it('throws [internal] when tenant/org scope or rbacService is missing', async () => {
    const { em } = createFakeEm(baseRows)
    const resolverNoRbac = createEntityReferenceResolver({
      id: 'test.company',
      entity: FakeEntity,
      em,
      rbacService: null,
      requiredFeatures: ['test.companies.view'],
    })

    await expect(
      resolverNoRbac.resolve([{ id: ID_1 }], { tenantId: TENANT_A, organizationId: '' }),
    ).rejects.toThrow('[internal]')

    await expect(
      resolverNoRbac.resolve([{ id: ID_1 }], {
        tenantId: TENANT_A,
        organizationId: ORG_A,
        principal: { userId: USER_ALLOWED },
      }),
    ).rejects.toThrow('[internal]')
  })

  it('skips the database for malformed-only batches and empty batches', async () => {
    const { em, queries } = createFakeEm(baseRows)
    const rbacService = createRbac(new Set([USER_ALLOWED]))
    const resolver = createEntityReferenceResolver({
      id: 'test.company',
      entity: FakeEntity,
      em,
      rbacService,
      requiredFeatures: ['test.companies.view'],
    })

    const empty = await resolver.resolve([], {
      tenantId: TENANT_A,
      organizationId: ORG_A,
      principal: { userId: USER_ALLOWED },
    })
    expect(empty.size).toBe(0)
    expect(queries).toHaveLength(0)

    const malformed = await resolver.resolve([{ id: 'bad-id' }, { id: '' }], {
      tenantId: TENANT_A,
      organizationId: ORG_A,
      principal: { userId: USER_ALLOWED },
    })
    expect(malformed.get('bad-id')).toEqual({ status: 'not_found' })
    expect(malformed.get('')).toEqual({ status: 'not_found' })
    expect(queries).toHaveLength(0)
  })

  it('supports alternateIdField alongside UUID primary keys in one batched query', async () => {
    const { em, queries } = createFakeEm(baseRows)
    const rbacService = createRbac(new Set([USER_ALLOWED]))
    const resolver = createEntityReferenceResolver<{ id: string; code: string; version: number }>({
      id: 'test.rule',
      entity: FakeEntity,
      em,
      rbacService,
      requiredFeatures: ['test.rules.view'],
      alternateIdField: 'code',
      alternateIdMaxLength: 50,
      fields: ['id', 'code', 'version'],
      getVersion: (row) => String(row.version),
    })

    const result = await resolver.resolve(
      [
        { id: ID_1, version: '3' },
        { id: 'RULE_TWO', version: '5' },
        { id: 'RULE_DEL' },
        { id: 'UNKNOWN_RULE' },
      ],
      { tenantId: TENANT_A, organizationId: ORG_A, principal: { userId: USER_ALLOWED } },
    )

    expect(queries).toHaveLength(1)
    expect(result.get(ID_1)).toEqual({ status: 'exists', version: '3' })
    expect(result.get('RULE_TWO')).toEqual({ status: 'version_mismatch', currentVersion: '7' })
    expect(result.get('RULE_DEL')).toEqual({ status: 'not_found' })
    expect(result.get('UNKNOWN_RULE')).toEqual({ status: 'not_found' })
  })
})
