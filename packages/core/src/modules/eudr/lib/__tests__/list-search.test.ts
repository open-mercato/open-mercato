import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { labelIdFilter } from '../list-search'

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
})
