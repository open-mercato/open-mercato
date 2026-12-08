import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import type { SearchConfig } from '../config'
import { findEntityIdsBySearchTokens, type SearchTokenDatabase } from '../tokenLookup'
import { tokenizeText } from '../tokenize'

/**
 * #11484: the list lookup now sends one full-word hash per query word. This pins, against a real
 * PostgreSQL, that it returns exactly the ids the former prefix-expanded lookup returned.
 */

const databaseUrl = process.env.OM_SEARCH_TOKENS_PG_URL
const describePostgres = databaseUrl ? describe : describe.skip

const ENTITY_TYPE = 'customers:customer_person_profile'
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

const config: SearchConfig = {
  enabled: true,
  minTokenLength: 3,
  enablePartials: true,
  hashAlgorithm: 'sha256',
  storeRawTokens: false,
  blocklistedFields: [],
}

const records: Array<Record<string, string>> = [
  { display_name: 'Lina Lowe', primary_email: 'lina.lowe@example.com', linked_in_url: 'https://www.linkedin.com/in/lina-lowe' },
  { display_name: 'Lin Smith', primary_email: 'lin@example.com', linked_in_url: 'https://www.linkedin.com/in/lin-smith' },
  { display_name: 'Linus Lindqvist', primary_email: 'linus@example.org', linked_in_url: 'https://www.linkedin.com/in/linus' },
  { display_name: 'Elar Dell', primary_email: 'elar@dell.example', linked_in_url: '' },
  { display_name: 'Elara Dellacroix', primary_email: 'elara@example.com', linked_in_url: '' },
  { display_name: 'Łukasz Żółć', primary_email: 'lukasz@example.pl', linked_in_url: '' },
  { display_name: 'Smithson Examination', primary_email: 'exam@clinic.example', linked_in_url: '' },
]

const queries = [
  'Lina', 'lin', 'Lowe', 'Lin Lowe', 'lina lowe', 'Elar Dell', 'Dell Elar', 'Elar', 'exam', 'example', 'smi',
  'Smith', 'Smithson', 'lukasz', 'Łukasz Zolc', 'linkedin', 'https', 'www linkedin', 'lina lina', 'Lindqvist Linus',
  'nomatch', 'lina example',
]

describePostgres('findEntityIdsBySearchTokens against PostgreSQL (#11484)', () => {
  let pool: Pool
  let db: Kysely<SearchTokenDatabase>
  let schema: string
  const ids: string[] = records.map(() => randomUUID())

  beforeAll(async () => {
    schema = `token_lookup_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely<SearchTokenDatabase>({ dialect: new PostgresDialect({ pool }) })
    await sql`create table search_tokens (
      entity_type text not null, entity_id text not null, field text not null, token_hash text not null,
      tenant_id uuid, organization_id uuid
    )`.execute(db)
    const rows = records.flatMap((record, index) => Object.entries(record).flatMap(([field, value]) =>
      tokenizeText(value, config).hashes.map((tokenHash) => ({
        entity_type: ENTITY_TYPE,
        entity_id: ids[index],
        field,
        token_hash: tokenHash,
        tenant_id: TENANT,
        organization_id: ORG,
      }))))
    await db.insertInto('search_tokens').values(rows).execute()
  })

  afterAll(async () => {
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  async function prefixExpandedIds(query: string, fields?: string[]): Promise<string[]> {
    const { hashes } = tokenizeText(query, config)
    if (!hashes.length) return []
    let builder = db
      .selectFrom('search_tokens')
      .select('entity_id')
      .where('entity_type', '=', ENTITY_TYPE)
      .where('token_hash', 'in', hashes)
      .where('tenant_id', '=', TENANT)
      .where('organization_id', '=', ORG)
    if (fields?.length) builder = builder.where('field', 'in', fields)
    const rows = await builder
      .groupBy('entity_id')
      .having(sql<boolean>`count(distinct token_hash) >= ${hashes.length}`)
      .execute()
    return rows.map((row) => row.entity_id).sort()
  }

  async function fullWordIds(query: string, fields?: string[]): Promise<string[]> {
    const result = await findEntityIdsBySearchTokens({
      db,
      entityType: ENTITY_TYPE,
      query,
      fields,
      scope: { tenantId: TENANT, organizationId: ORG },
      config,
    })
    return result.matched ? [...result.ids].sort() : []
  }

  it.each(queries)('returns the same ids as the prefix-expanded lookup for %p', async (query) => {
    expect(await fullWordIds(query)).toEqual(await prefixExpandedIds(query))
  })

  it.each(queries)('returns the same ids for %p when scoped to name and email', async (query) => {
    const fields = ['display_name', 'primary_email']
    expect(await fullWordIds(query, fields)).toEqual(await prefixExpandedIds(query, fields))
  })

  it('still matches a typed prefix and still narrows on every word', async () => {
    expect(await fullWordIds('smi')).toEqual([ids[1], ids[6]].sort())
    expect(await fullWordIds('Elar Dell')).toEqual([ids[3], ids[4]].sort())
    expect(await fullWordIds('lina lowe')).toEqual([ids[0]])
  })
})
