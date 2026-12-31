import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { labelIdFilter } from '../list-search'
import { resolveDetailReadScope } from '../detail-read-scope'

const database = new Kysely<{ records: { id: string } }>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

describe('EUDR label searches', () => {
  const auth = { tenantId: 'tenant', orgId: 'home' }

  it.each([
    ['eudr_plots', "supplier_snapshot ->> 'displayName'"],
    ['eudr_evidence_submissions', "supplier_snapshot ->> 'displayName'"],
    ['eudr_due_diligence_statements', 'title'],
  ] as const)('keeps the scoped %s search inside the paginated query', (source, label) => {
    const pattern = "%O'Connor%"
    const filter = labelIdFilter({ auth, organizationIds: ['selected', 'other'] }, source, pattern)
    const query = database.selectFrom('records').select('id').where('id', 'in', filter.$in).limit(20).compile()

    expect(query.sql.replace(/\s+/g, ' ')).toContain(
      `"id" in (select id from "${source}" where tenant_id = $1 and organization_id in ($2, $3) and deleted_at is null and ${label} ilike $4) limit $5`,
    )
    expect(query.parameters).toEqual(['tenant', 'selected', 'other', pattern, 20])
  })

  it('never falls back to the home organization for an empty scope', () => {
    expect(labelIdFilter({ auth, organizationIds: [] }, 'eudr_plots', '%a%')).toEqual({ $in: [] })
    expect(labelIdFilter({ organizationIds: ['selected'] }, 'eudr_plots', '%a%')).toEqual({ $in: [] })
  })

  const allScope = { tenantId: 'tenant', selectedId: null, allowedIds: null, filterIds: null }
  const allContext = {
    auth: { tenantId: 'tenant', orgId: null },
    organizationIds: null,
    selectedOrganizationId: null,
    organizationScope: allScope,
  }

  it.each([
    ['eudr_plots', "supplier_snapshot ->> 'displayName'"],
    ['eudr_evidence_submissions', "supplier_snapshot ->> 'displayName'"],
    ['eudr_due_diligence_statements', 'title'],
  ] as const)('keeps authorized aggregate %s labels tenant-bound before page two', (source, label) => {
    const filter = labelIdFilter(allContext, source, '%supplier-only%')
    const query = database.selectFrom('records').select('id').where('id', 'in', filter.$in).limit(1).offset(1).compile()

    expect(query.sql.replace(/\s+/g, ' ')).toContain(
      `"id" in (select id from "${source}" where tenant_id = $1 and deleted_at is null and ${label} ilike $2) limit $3 offset $4`,
    )
    expect(query.parameters).toEqual(['tenant', '%supplier-only%', 1, 1])
    expect(resolveDetailReadScope(allContext)).toEqual({ tenantId: 'tenant', organizationFilter: null, decryptionOrganizationId: null })
  })

  it.each([
    { ...allContext, organizationScope: null },
    { ...allContext, organizationScope: undefined },
    { ...allContext, organizationIds: undefined },
    { ...allContext, selectedOrganizationId: undefined },
    { ...allContext, auth: null },
    { ...allContext, organizationScope: { ...allScope, tenantId: 'foreign-tenant' } },
    { ...allContext, organizationScope: { ...allScope, selectionRejected: true } },
    { ...allContext, organizationScope: { ...allScope, allowedIds: ['selected'] } },
    { ...allContext, organizationScope: { ...allScope, selectedId: 'selected', filterIds: ['selected'] } },
    { ...allContext, organizationIds: [] },
    { ...allContext, auth, organizationScope: { ...allScope, allowedIds: [] } },
    { ...allContext, auth, organizationScope: { ...allScope, filterIds: [] } },
  ])('does not interpret missing, foreign, rejected or denied scope as aggregate access (%#)', (context) => {
    expect(resolveDetailReadScope(context)).toBeNull()
    expect(labelIdFilter(context, 'eudr_plots', '%supplier%')).toEqual({ $in: [] })
  })

  it('preserves selected scope and the legacy home-scope fallback', () => {
    expect(resolveDetailReadScope({ auth, organizationIds: ['selected', 'selected'], selectedOrganizationId: 'selected' })).toEqual({
      tenantId: 'tenant', organizationFilter: { $in: ['selected'] }, decryptionOrganizationId: 'selected',
    })
    expect(resolveDetailReadScope({ auth })).toEqual({
      tenantId: 'tenant', organizationFilter: 'home', decryptionOrganizationId: 'home',
    })
  })

})
