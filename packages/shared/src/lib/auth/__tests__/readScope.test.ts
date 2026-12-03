import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import {
  applyReadScopeToKysely,
  isNoneScope,
  normalizeReadScopeData,
  readScopeToMikroFilter,
  recordReadScope,
  systemScope,
  type ReadScope,
  type ReadScopeData,
} from '../readScope'
import { testScope } from '../../testing/readScope'

type AuditRow = {
  id: string
  tenant_id: string | null
  organization_id: string | null
}

type TestDatabase = {
  audit_rows: AuditRow
}

const db = new Kysely<TestDatabase>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const columns = { tenantColumn: 'tenant_id', organizationColumn: 'organization_id' }
const fields = { tenantField: 'tenantId', organizationField: 'organizationId' }

const TENANT = 't-1'
const ORG_A = 'org-a'
const ORG_B = 'org-b'

function compileScoped(scope: ReadScopeData) {
  const query = applyReadScopeToKysely(db.selectFrom('audit_rows').select('id'), scope, columns)
  const compiled = query.compile()
  return { sql: compiled.sql, parameters: [...compiled.parameters] }
}

describe('applyReadScopeToKysely', () => {
  it.each<[string, ReadScopeData, string, unknown[]]>([
    [
      'allTenants + all',
      { kind: 'allTenants', organizations: { kind: 'all' } },
      'select "id" from "audit_rows"',
      [],
    ],
    [
      'allTenants + some [one]',
      { kind: 'allTenants', organizations: { kind: 'some', ids: [ORG_A] } },
      'select "id" from "audit_rows" where "organization_id" = $1',
      [ORG_A],
    ],
    [
      'allTenants + some [many]',
      { kind: 'allTenants', organizations: { kind: 'some', ids: [ORG_A, ORG_B] } },
      'select "id" from "audit_rows" where "organization_id" in ($1, $2)',
      [ORG_A, ORG_B],
    ],
    [
      'tenant + all',
      { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'all' } },
      'select "id" from "audit_rows" where "tenant_id" = $1',
      [TENANT],
    ],
    [
      'tenant + some [one]',
      { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'some', ids: [ORG_A] } },
      'select "id" from "audit_rows" where "tenant_id" = $1 and "organization_id" = $2',
      [TENANT, ORG_A],
    ],
    [
      'tenant + some [many]',
      { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'some', ids: [ORG_A, ORG_B] } },
      'select "id" from "audit_rows" where "tenant_id" = $1 and "organization_id" in ($2, $3)',
      [TENANT, ORG_A, ORG_B],
    ],
    ['none', { kind: 'none' }, 'select "id" from "audit_rows" where false', []],
  ])('compiles %s', (_label, scope, expectedSql, expectedParameters) => {
    expect(compileScoped(scope)).toEqual({ sql: expectedSql, parameters: expectedParameters })
  })

  it('compiles fail-closed data to the none predicate', () => {
    expect(compileScoped({ kind: 'tenant', tenantId: '  ', organizations: { kind: 'all' } }).sql)
      .toBe('select "id" from "audit_rows" where false')
    expect(compileScoped({
      kind: 'tenant',
      tenantId: TENANT,
      organizations: { kind: 'some', ids: [''] as unknown as [string] },
    }).sql).toBe('select "id" from "audit_rows" where false')
  })

  it('keeps predicates already on the query', () => {
    const query = applyReadScopeToKysely(
      db.selectFrom('audit_rows').select(['id', 'tenant_id']).where('id', '=', 'row-1'),
      testScope({ kind: 'tenant', tenantId: TENANT, organizations: { kind: 'all' } }),
      columns,
    )
    const compiled = query.compile()
    expect(compiled.sql).toBe('select "id", "tenant_id" from "audit_rows" where "id" = $1 and "tenant_id" = $2')
    expect(compiled.parameters).toEqual(['row-1', TENANT])
  })

  it('accepts a typed Kysely select builder without casts and preserves its type', () => {
    const base = db.selectFrom('audit_rows').select(['id', 'organization_id'])
    const scoped: typeof base = applyReadScopeToKysely(base, systemScope({ tenantId: TENANT }), columns)
    expect(scoped.compile().sql).toBe('select "id", "organization_id" from "audit_rows" where "tenant_id" = $1')
  })
})

describe('readScopeToMikroFilter', () => {
  it.each<[string, ReadScopeData, Record<string, unknown>]>([
    ['allTenants + all', { kind: 'allTenants', organizations: { kind: 'all' } }, {}],
    [
      'allTenants + some [one]',
      { kind: 'allTenants', organizations: { kind: 'some', ids: [ORG_A] } },
      { organizationId: ORG_A },
    ],
    [
      'allTenants + some [many]',
      { kind: 'allTenants', organizations: { kind: 'some', ids: [ORG_A, ORG_B] } },
      { organizationId: { $in: [ORG_A, ORG_B] } },
    ],
    ['tenant + all', { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'all' } }, { tenantId: TENANT }],
    [
      'tenant + some [one]',
      { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'some', ids: [ORG_A] } },
      { tenantId: TENANT, organizationId: ORG_A },
    ],
    [
      'tenant + some [many]',
      { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'some', ids: [ORG_A, ORG_B] } },
      { tenantId: TENANT, organizationId: { $in: [ORG_A, ORG_B] } },
    ],
    ['none', { kind: 'none' }, { id: { $in: [] } }],
  ])('builds %s', (_label, scope, expected) => {
    expect(readScopeToMikroFilter(scope, fields)).toEqual(expected)
  })

  it('builds the none filter for a blank tenant', () => {
    expect(readScopeToMikroFilter({ kind: 'tenant', tenantId: '', organizations: { kind: 'all' } }, fields))
      .toEqual({ id: { $in: [] } })
  })
})

describe('normalizeReadScopeData', () => {
  it.each<[string, ReadScopeData]>([
    ['empty tenant', { kind: 'tenant', tenantId: '', organizations: { kind: 'all' } }],
    ['blank tenant', { kind: 'tenant', tenantId: '   ', organizations: { kind: 'all' } }],
    [
      'non-string tenant',
      { kind: 'tenant', tenantId: null as unknown as string, organizations: { kind: 'all' } },
    ],
    [
      'empty organization ids',
      { kind: 'tenant', tenantId: TENANT, organizations: { kind: 'some', ids: [] as unknown as [string] } },
    ],
    [
      'blank organization ids',
      { kind: 'allTenants', organizations: { kind: 'some', ids: [' ', ''] as unknown as [string] } },
    ],
    [
      'missing organization ids',
      { kind: 'allTenants', organizations: { kind: 'some' } as unknown as { kind: 'some'; ids: [string] } },
    ],
  ])('fails closed on %s', (_label, data) => {
    expect(normalizeReadScopeData(data)).toEqual({ kind: 'none' })
    expect(isNoneScope(data)).toBe(true)
  })

  it('returns none for malformed in-process scope data instead of throwing', () => {
    const malformed = [
      undefined,
      null,
      { kind: 'unknown' },
      { kind: 'tenant', tenantId: 'tenant-1' },
      { kind: 'allTenants', organizations: { kind: 'some' } },
      { kind: 'tenant', tenantId: 'tenant-1', organizations: { kind: 'some', ids: 'org-1' } },
      { kind: 'tenant', tenantId: 'tenant-1', organizations: { kind: 'other' } },
    ]
    for (const data of malformed) {
      expect(normalizeReadScopeData(data as unknown as ReadScopeData)).toEqual({ kind: 'none' })
    }
  })

  it('trims and dedupes organization ids and trims the tenant', () => {
    expect(normalizeReadScopeData({
      kind: 'tenant',
      tenantId: ` ${TENANT} `,
      organizations: { kind: 'some', ids: [ORG_A, ` ${ORG_A}`, '', ORG_B, ORG_B] },
    })).toEqual({ kind: 'tenant', tenantId: TENANT, organizations: { kind: 'some', ids: [ORG_A, ORG_B] } })
  })

  it('keeps valid scopes unchanged', () => {
    const data: ReadScopeData = { kind: 'allTenants', organizations: { kind: 'all' } }
    expect(normalizeReadScopeData(data)).toEqual(data)
    expect(isNoneScope(data)).toBe(false)
  })
})

describe('systemScope', () => {
  it('returns a tenant scope over all organizations', () => {
    expect(systemScope({ tenantId: ` ${TENANT} ` }))
      .toEqual({ kind: 'tenant', tenantId: TENANT, organizations: { kind: 'all' } })
  })

  it.each(['', '   '])('throws on blank tenant %p', (tenantId) => {
    expect(() => systemScope({ tenantId })).toThrow('[internal] systemScope requires a non-empty tenantId')
  })

  it('throws on a non-string tenant', () => {
    expect(() => systemScope({ tenantId: undefined as unknown as string })).toThrow()
  })

  it('allTenants reads every tenant and organization', () => {
    expect(systemScope.allTenants()).toEqual({ kind: 'allTenants', organizations: { kind: 'all' } })
  })
})

describe('branded constructors', () => {
  it('testScope normalizes its input through unsafeCreateReadScope', () => {
    expect(testScope({ kind: 'tenant', tenantId: ' ', organizations: { kind: 'all' } }))
      .toEqual({ kind: 'none' })
    expect(testScope({ kind: 'allTenants', organizations: { kind: 'some', ids: [ORG_A, ORG_A] } }))
      .toEqual({ kind: 'allTenants', organizations: { kind: 'some', ids: [ORG_A] } })
  })

  it('rejects a plain object literal as a ReadScope at compile time', () => {
    // @ts-expect-error a plain literal lacks the ReadScope brand
    const scope: ReadScope = { kind: 'allTenants', organizations: { kind: 'all' } }
    const branded: ReadScope = systemScope.allTenants()
    expect(scope).toEqual(branded)
  })
})

describe('recordReadScope', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '22222222-2222-4222-8222-222222222222'

  it('reads one organization of the tenant when both ids are given', () => {
    expect(recordReadScope({ tenantId, organizationId })).toEqual({
      kind: 'tenant',
      tenantId,
      organizations: { kind: 'some', ids: [organizationId] },
    })
  })

  it('reads the whole tenant for an explicit null organization', () => {
    expect(recordReadScope({ tenantId, organizationId: null })).toEqual({
      kind: 'tenant',
      tenantId,
      organizations: { kind: 'all' },
    })
  })

  it.each([
    ['empty tenant', { tenantId: '', organizationId }],
    ['blank tenant', { tenantId: '   ', organizationId }],
    ['null tenant', { tenantId: null, organizationId }],
    ['null tenant with a null organization', { tenantId: null, organizationId: null }],
    ['empty organization', { tenantId, organizationId: '' }],
    ['blank organization', { tenantId, organizationId: '  ' }],
  ])('fails closed to none for a %s', (_label, input) => {
    const scope = recordReadScope(input)
    expect(scope.kind).toBe('none')
    expect(isNoneScope(scope)).toBe(true)
  })

  it('fails closed to none when the organization key is missing at runtime', () => {
    const input = { tenantId } as unknown as { tenantId: string; organizationId: string | null }
    expect(recordReadScope(input).kind).toBe('none')
  })

  it('never produces allTenants', () => {
    const inputs = [
      { tenantId, organizationId },
      { tenantId, organizationId: null },
      { tenantId: '', organizationId: null },
      { tenantId: null, organizationId: null },
    ]
    for (const input of inputs) expect(recordReadScope(input).kind).not.toBe('allTenants')
  })

  it('compiles the record scope to the same predicate a caller passed before', () => {
    expect(readScopeToMikroFilter(recordReadScope({ tenantId, organizationId }), { tenantField: 'tenantId', organizationField: 'organizationId' }))
      .toEqual({ tenantId, organizationId })
    expect(readScopeToMikroFilter(recordReadScope({ tenantId, organizationId: null }), { tenantField: 'tenantId', organizationField: 'organizationId' }))
      .toEqual({ tenantId })
  })
})
