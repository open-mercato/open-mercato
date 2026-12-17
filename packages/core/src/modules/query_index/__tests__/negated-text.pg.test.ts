import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine, clearColumnExistsCache } from '@open-mercato/shared/lib/query/engine'
import { compileTreeToWhere, makeRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { clearSearchTokenDictionaryCache, ensureSearchTokenEntityTypeId, ensureSearchTokenFieldIds } from '@open-mercato/shared/lib/search/dictionary'
import { invalidateAllSearchTokenSchemaCaches } from '@open-mercato/shared/lib/search/storageMode'
import { clearSearchTokenKeyCache, deriveSearchTokenKeySet, hashSearchToken } from '@open-mercato/shared/lib/search/tokenKey'
import type { QueryEngine, QueryOptions } from '@open-mercato/shared/lib/query/types'
import { HybridQueryEngine, clearBaseTableExistsCache } from '../lib/engine'

const databaseUrl = process.env.OM_QUERY_NEGATION_PG_URL
const postgresSuite = databaseUrl ? describe : describe.skip
const schema = `query_negation_${randomUUID().replaceAll('-', '')}`
const tenantId = randomUUID()
const organizationId = randomUUID()
const otherTenantId = randomUUID()
const otherOrganizationId = randomUUID()
const entity = 'auth:user'
const ciphertext = 'QUFBQUFBQUFBQUFB:QUFB:QUFBQUFBQUFBQUFBQUFBQQ==:v1'
const identifiers = Object.fromEntries(['alpha', 'reverse', 'omega', 'literal', 'empty', 'null', 'unindexed', 'wrongTenant', 'wrongOrganization', 'wrongField', 'wrongEntity'].map((name) => [name, randomUUID()]))
const profileIds: Record<string, string> = Object.fromEntries(Object.keys(identifiers).map((key) => [key, randomUUID()]))
type Database = Record<string, Record<string, unknown>>

postgresSuite('negated text through real PostgreSQL query engines (#7996)', () => {
  let administrativeDb: Kysely<Database>
  let database: Kysely<Database>
  let queryPool: Pool
  const executedSql: string[] = []
  const executedQueries: Array<{ sql: string; parameters: readonly unknown[] }> = []

  beforeAll(async () => {
    administrativeDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
    await sql`create schema ${sql.id(schema)}`.execute(administrativeDb)
    queryPool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    database = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: queryPool }),
      log: (event) => {
        if (event.level === 'query') {
          executedSql.push(event.query.sql)
          executedQueries.push({ sql: event.query.sql, parameters: event.query.parameters })
        }
      },
    })
    const definitions = [
      'create table users (id uuid primary key, tenant_id uuid not null, organization_id uuid, deleted_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(), display_name text, secret text)',
      'create table profiles (id uuid primary key, user_id uuid, tenant_id uuid, organization_id uuid, deleted_at timestamptz, secret text)',
      'create table search_tokens (entity_type text, entity_id text, field text, token_hash text, tenant_id uuid, organization_id uuid)',
      'create table entity_indexes (id uuid primary key, entity_type text, entity_id text, tenant_id uuid, organization_id uuid, deleted_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(), doc jsonb)',
      'create table custom_entities_storage (entity_type text, entity_id text, tenant_id uuid, organization_id uuid, deleted_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(), doc jsonb)',
      'create table custom_field_defs (entity_id text, key text, is_active boolean, kind text, config_json jsonb, tenant_id uuid, organization_id uuid, updated_at timestamptz default now(), deleted_at timestamptz)',
      'create table custom_field_values (id uuid, entity_id text, record_id text, field_key text, tenant_id uuid, organization_id uuid, value_text text, value_multiline text, value_int integer, value_float double precision, value_bool boolean)',
      'create table entity_index_coverage (entity_type text, tenant_id uuid, organization_id uuid, with_deleted boolean, base_count integer, indexed_count integer, vector_indexed_count integer, refreshed_at timestamptz)',
    ]
    for (const definition of definitions) await sql.raw(definition).execute(database)
    const names: Record<string, string | null> = { alpha: 'Daniel Harris', reverse: 'Harris Daniel', omega: 'Omega', literal: 'x%_\\suffix', empty: '', null: null, unindexed: 'Missing', wrongTenant: 'Wrong tenant', wrongOrganization: 'Wrong organization', wrongField: 'Wrong field', wrongEntity: 'Wrong entity' }
    const bareLabels: Record<string, unknown> = {
      alpha: [ciphertext, 'Alpha'], reverse: [ciphertext, 'Omega'], omega: ['Omega'], literal: 'Omega',
      empty: [], null: { nested: 'Omega' }, unindexed: [ciphertext, 'Omega'],
      wrongTenant: [ciphertext, 'Omega'], wrongOrganization: [ciphertext, 'Omega'], wrongField: [ciphertext, 'Omega'],
      wrongEntity: [ciphertext, 'Omega'],
    }
    for (const [key, id] of Object.entries(identifiers)) {
      await database.insertInto('users').values({ id, tenant_id: tenantId, organization_id: organizationId, display_name: names[key], secret: ciphertext }).execute()
      const labels = key === 'alpha' ? ['Daniel', 'Omega'] : key === 'omega' ? ['Omega'] : []
      const privateValues = ['alpha', 'omega', 'unindexed'].includes(key) ? key === 'unindexed' ? [ciphertext, 'Omega'] : [ciphertext] : []
      const document = JSON.stringify({ display_name: names[key], secret: ciphertext, labels: bareLabels[key], 'cf:labels': labels, 'cf:private': privateValues })
      await database.insertInto('entity_indexes').values({ id: randomUUID(), entity_type: entity, entity_id: id, tenant_id: tenantId, organization_id: organizationId, doc: document }).execute()
      await database.insertInto('custom_entities_storage').values({ entity_type: entity, entity_id: id, tenant_id: tenantId, organization_id: organizationId, doc: document }).execute()
      for (const privateValue of privateValues) {
        await database.insertInto('custom_field_values').values({ id: randomUUID(), entity_id: entity, record_id: id, field_key: 'private', tenant_id: tenantId, organization_id: organizationId, value_text: privateValue }).execute()
      }
      for (const label of labels) {
        await database.insertInto('custom_field_values').values({ id: randomUUID(), entity_id: entity, record_id: id, field_key: 'labels', tenant_id: tenantId, organization_id: organizationId, value_text: label }).execute()
      }
    }
    for (const key of ['alpha', 'reverse', 'wrongTenant', 'wrongOrganization', 'wrongField', 'wrongEntity']) {
      for (const hash of tokenizeText(key === 'alpha' ? 'Daniel' : 'Omega', resolveSearchConfig()).hashes) {
        await database.insertInto('search_tokens').values({
          entity_type: key === 'wrongEntity' ? 'auth:profile' : entity,
          entity_id: identifiers[key], field: key === 'wrongField' ? 'other' : 'labels', token_hash: hash,
          tenant_id: key === 'wrongTenant' ? otherTenantId : tenantId,
          organization_id: key === 'wrongOrganization' ? otherOrganizationId : organizationId,
        }).execute()
      }
    }
    await database.insertInto('custom_field_defs').values({ entity_id: entity, key: 'labels', is_active: true, kind: 'text', config_json: '{}', tenant_id: tenantId, organization_id: organizationId }).execute()
    await database.insertInto('custom_field_defs').values({ entity_id: entity, key: 'private', is_active: true, kind: 'text', config_json: '{"encrypted":true}', tenant_id: tenantId, organization_id: organizationId }).execute()
    for (const [key, term] of Object.entries({ alpha: 'Daniel', omega: 'Omega' })) {
      for (const hash of tokenizeText(term, resolveSearchConfig()).hashes) {
        await database.insertInto('search_tokens').values({ entity_type: entity, entity_id: identifiers[key], field: 'cf:private', token_hash: hash, tenant_id: tenantId, organization_id: organizationId }).execute()
      }
    }
    await database.insertInto('entity_index_coverage').values({ entity_type: entity, tenant_id: tenantId, organization_id: organizationId, with_deleted: false, base_count: Object.keys(identifiers).length, indexed_count: Object.keys(identifiers).length, vector_indexed_count: 0, refreshed_at: new Date() }).execute()
    for (const [key, text] of [['alpha', 'Daniel Harris'], ['reverse', 'Harris Daniel'], ['omega', 'Omega'], ['wrongTenant', 'Omega'], ['wrongOrganization', 'Omega'], ['wrongField', 'Omega'], ['wrongEntity', 'Omega']]) {
      for (const hash of tokenizeText(text, resolveSearchConfig()).hashes) {
        await database.insertInto('search_tokens').values({ entity_type: key === 'wrongEntity' ? 'auth:profile' : entity, entity_id: identifiers[key], field: key === 'wrongField' ? 'other' : 'secret', token_hash: hash, tenant_id: key === 'wrongTenant' ? otherTenantId : tenantId, organization_id: key === 'wrongOrganization' ? otherOrganizationId : organizationId }).execute()
      }
    }
    for (const [key, text] of Object.entries({ alpha: 'Daniel Harris', omega: 'Omega' })) {
      await database.insertInto('profiles').values({ id: profileIds[key as keyof typeof profileIds], user_id: identifiers[key], tenant_id: tenantId, organization_id: organizationId, secret: ciphertext }).execute()
      for (const hash of tokenizeText(text, resolveSearchConfig()).hashes) {
        await database.insertInto('search_tokens').values({ entity_type: 'auth:profile', entity_id: profileIds[key as keyof typeof profileIds], field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: organizationId }).execute()
      }
    }
    for (const key of ['unindexed', 'wrongTenant', 'wrongOrganization', 'wrongField', 'wrongEntity']) {
      await database.insertInto('profiles').values({ id: profileIds[key], user_id: identifiers[key], tenant_id: tenantId, organization_id: organizationId, secret: ciphertext }).execute()
    }
    for (let position = 0; position < 4; position += 1) {
      await database.insertInto('custom_field_defs').values({ entity_id: entity, key: `unrelated_${position}`, is_active: true, kind: 'text', config_json: '{}', tenant_id: tenantId, organization_id: organizationId }).execute()
    }
    await database.insertInto('custom_field_defs').values([
      { entity_id: 'auth:profile', key: 'secondary_private', is_active: true, kind: 'text', config_json: '{"encrypted":true}', tenant_id: tenantId, organization_id: organizationId },
      { entity_id: entity, key: 'shared', is_active: true, kind: 'text', config_json: '{}', tenant_id: tenantId, organization_id: organizationId },
      { entity_id: 'auth:profile', key: 'shared', is_active: true, kind: 'text', config_json: '{}', tenant_id: tenantId, organization_id: organizationId },
    ]).execute()
    for (const key of ['alpha', 'omega', 'unindexed', 'wrongTenant', 'wrongOrganization', 'wrongField', 'wrongEntity']) {
      const shared = key === 'alpha' ? 'Omega' : key === 'omega' ? 'Daniel' : null
      await database.insertInto('entity_indexes').values({ id: randomUUID(), entity_type: 'auth:profile', entity_id: profileIds[key], tenant_id: tenantId, organization_id: organizationId, doc: JSON.stringify({ 'cf:secondary_private': [ciphertext], 'cf:shared': shared }) }).execute()
      await database.insertInto('custom_field_values').values({ id: randomUUID(), entity_id: 'auth:profile', record_id: profileIds[key], field_key: 'secondary_private', tenant_id: tenantId, organization_id: organizationId, value_text: ciphertext }).execute()
      if (shared !== null) await database.insertInto('custom_field_values').values({ id: randomUUID(), entity_id: 'auth:profile', record_id: profileIds[key], field_key: 'shared', tenant_id: tenantId, organization_id: organizationId, value_text: shared }).execute()
      if (key === 'unindexed') continue
      for (const hash of tokenizeText(key === 'alpha' ? 'Daniel' : 'Omega', resolveSearchConfig()).hashes) {
        await database.insertInto('search_tokens').values({ entity_type: key === 'wrongEntity' ? entity : 'auth:profile', entity_id: profileIds[key], field: key === 'wrongField' ? 'cf:other' : 'cf:secondary_private', token_hash: hash, tenant_id: key === 'wrongTenant' ? otherTenantId : tenantId, organization_id: key === 'wrongOrganization' ? otherOrganizationId : organizationId }).execute()
      }
    }
    for (const key of ['alpha', 'omega']) {
      const shared = key === 'alpha' ? 'Daniel' : 'Omega'
      await database.insertInto('custom_field_values').values({ id: randomUUID(), entity_id: entity, record_id: identifiers[key], field_key: 'shared', tenant_id: tenantId, organization_id: organizationId, value_text: shared }).execute()
      await sql`update entity_indexes set doc = doc || ${JSON.stringify({ 'cf:shared': shared })}::jsonb where entity_type = ${entity} and entity_id = ${identifiers[key]}`.execute(database)
    }

  })

  afterAll(async () => {
    if (database) await database.destroy()
    if (administrativeDb) {
      await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(administrativeDb)
      await administrativeDb.destroy()
    }
  })

  beforeEach(() => {
    clearColumnExistsCache()
    clearBaseTableExistsCache()
    clearSearchTokenPresenceCache()
  })

  function engines(): Array<{ name: string; engine: QueryEngine; options?: QueryOptions }> {
    const manager = { getKysely: () => database, getMetadata: () => ({ find: (name: string) => name === 'User' ? { tableName: 'users' } : name === 'Profile' ? { tableName: 'profiles' } : undefined, getAll: () => [{ tableName: 'users' }, { tableName: 'profiles' }] }) } as unknown as EntityManager
    const resolver = () => ({ getEncryptedFieldNames: async () => ['secret'] })
    const basic = new BasicQueryEngine(manager, () => database, resolver)
    const hybrid = new HybridQueryEngine(manager, basic, undefined, undefined, resolver)
    return [{ name: 'basic', engine: basic }, { name: 'hybrid', engine: hybrid }, { name: 'custom storage', engine: hybrid, options: { forceCustomEntityStorage: true } }]
  }

  async function ids(engine: QueryEngine, filters: QueryOptions['filters'], options?: QueryOptions): Promise<string[]> {
    const result = await engine.query<{ id: string }>(entity, { tenantId, organizationId, fields: ['id'], decryptEncryptedFields: false, skipAutoReindex: true, filters, ...options })
    return result.items.map((row) => row.id).sort()
  }

  test.each(['%', '_', '\\', 'x', ''])('preserves compiler escaping and empty-term semantics for %j', async (term) => {
    const filters = compileTreeToWhere(makeRuleTree({ field: 'display_name', operator: 'does_not_contain', value: term }))
    const expected = Object.entries(identifiers).filter(([key]) => term === '' || (key !== 'literal' && key !== 'null')).map(([, id]) => id).sort()
    for (const current of engines()) expect(await ids(current.engine, filters ?? {}, current.options)).toEqual(expected)
  })

  test('does not escape wrapper wildcards or double-escape already emitted patterns', async () => {
    for (const current of engines()) {
      expect(await ids(current.engine, { display_name: { $not: { $ilike: '%' } } }, current.options)).toEqual([])
      const expected = Object.entries(identifiers).filter(([key]) => key !== 'empty' && key !== 'null').map(([, id]) => id).sort()
      expect(await ids(current.engine, { display_name: { $not: { $ilike: '' } } }, current.options)).toEqual(expected)
    }
  })

  test('requires correctly scoped encrypted token evidence and matches multiword tokens without order dependence', async () => {
    for (const current of engines()) {
      const result = await ids(current.engine, { secret: { $not: { $ilike: '%Harris Daniel%' } } }, current.options)
      expect(result).toEqual([identifiers.omega])
    }
  })

  test('rejects short encrypted base patterns and excludes unsearchable encrypted document values', async () => {
    for (const current of engines()) {
      const query = ids(current.engine, { secret: { $not: { $ilike: '%x%' } } }, current.options)
      if (current.options?.forceCustomEntityStorage) expect(await query).toEqual([])
      else await expect(query).rejects.toThrow(TypeError)
    }
  })

  test('preserves OR siblings while a negative encrypted branch requires its own scoped index evidence', async () => {
    for (const current of engines()) {
      const result = await ids(current.engine, { $or: [{ secret: { $not: { $ilike: '%Daniel%' } } }, { id: identifiers.alpha }] }, current.options)
      expect(result).toEqual([identifiers.alpha, identifiers.omega].sort())
    }
  })

  test('custom-field negation excludes a record when any sibling value matches', async () => {
    const filters = { 'cf:labels': { $not: { $ilike: '%Daniel%' } } }
    for (const current of engines()) expect({ engine: current.name, ids: await ids(current.engine, filters, current.options) }).toEqual({ engine: current.name, ids: [identifiers.omega] })
  })

  test.each([false, true])('bare custom-storage negation preserves JSON types, scope evidence and totals (OR %s)', async (grouped) => {
    const hybrid = engines().find((current) => current.name === 'custom storage')!
    const negative = { labels: { $not: { $ilike: '%Daniel%' } } }
    const filters = grouped ? { $or: [negative, { id: randomUUID() }] } : negative
    const result = await hybrid.engine.query<{ id: string }>(entity, {
      tenantId, organizationId, fields: ['id'], decryptEncryptedFields: false, skipAutoReindex: true,
      forceCustomEntityStorage: true, filters,
    })
    expect(result.items.map((row) => row.id).sort()).toEqual([identifiers.reverse, identifiers.omega, identifiers.literal].sort())
    expect(result.total).toBe(3)
  })

  test('encrypted custom-field arrays require correctly scoped field-level evidence', async () => {
    for (const current of engines()) {
      expect(await ids(current.engine, { 'cf:private': { $not: { $ilike: '%Daniel%' } } }, current.options)).toEqual([identifiers.omega])
      expect(await ids(current.engine, { 'cf:private': { $not: { $ilike: '%x%' } } }, current.options)).toEqual([])
      expect(await ids(current.engine, { $or: [{ 'cf:private': { $not: { $ilike: '%Daniel%' } } }, { id: identifiers.alpha }] }, current.options)).toEqual([identifiers.alpha, identifiers.omega].sort())
    }
  })

  test('disabling search rejects encrypted base negation and never admits ciphertext documents', async () => {
    const previous = process.env.OM_SEARCH_ENABLED
    process.env.OM_SEARCH_ENABLED = 'false'
    clearSearchTokenPresenceCache()
    try {
      for (const current of engines()) {
        const query = ids(current.engine, { secret: { $not: { $ilike: '%Daniel%' } } }, current.options)
        if (current.options?.forceCustomEntityStorage) expect(await query).toEqual([])
        else await expect(query).rejects.toThrow(TypeError)
      }
    } finally {
      if (previous === undefined) delete process.env.OM_SEARCH_ENABLED
      else process.env.OM_SEARCH_ENABLED = previous
      clearSearchTokenPresenceCache()
    }
  })

  test('keeps joined encrypted negation inside its original OR disjunct', async () => {
    const joins = [{ alias: 'profile', entityId: 'auth:profile', from: { field: 'id' }, to: { field: 'user_id' } }]
    for (const current of engines().filter((entry) => !entry.options?.forceCustomEntityStorage)) {
      expect(await ids(current.engine, { $or: [
        { 'profile.secret': { $not: { $ilike: '%Daniel%' } } }, { id: identifiers.alpha },
      ] }, { joins })).toEqual([identifiers.alpha, identifiers.omega].sort())
      expect(await ids(current.engine, { $or: [
        { $and: [{ 'profile.secret': { $not: { $ilike: '%Daniel%' } } }, { display_name: 'Omega' }] },
        { id: identifiers.unindexed },
      ] }, { joins })).toEqual([identifiers.omega, identifiers.unindexed].sort())
    }
  })

  test('base-qualified negative leaves retain their OR sibling', async () => {
    for (const current of engines().filter((entry) => !entry.options?.forceCustomEntityStorage)) {
      expect(await ids(current.engine, { $or: [
        { 'base.secret': { $not: { $ilike: '%Daniel%' } } }, { id: identifiers.alpha },
      ] })).toEqual([identifiers.alpha, identifiers.omega].sort())
    }
  })

  test('supports direct normalized negative arrays while retaining OR metadata', async () => {
    for (const current of engines()) {
      expect(await ids(current.engine, [
        { field: 'secret', op: 'not_ilike', value: '%Daniel%', orGroup: 'negative' },
        { field: 'id', op: 'eq', value: identifiers.alpha, orGroup: 'id' },
      ], current.options)).toEqual([identifiers.alpha, identifiers.omega].sort())
    }
  })

  test('unresolved and ambiguous sources reject negative filters instead of dropping them', async () => {
    const sourceCases: QueryOptions[] = [
      { filters: { 'unknown.secret': { $not: { $ilike: '%Daniel%' } } } },
      { joins: [{ alias: 'profile', table: 'profiles', from: { field: 'id' }, to: { field: 'user_id' } }], filters: { 'profile.secret': { $not: { $ilike: '%Daniel%' } } } },
      { joins: [{ alias: 'profile', entityId: 'auth:profile', from: { field: 'id' }, to: { field: 'user_id' } }], filters: { 'profile.missing': { $not: { $ilike: '%Daniel%' } } } },
    ]
    for (const current of engines().filter((entry) => !entry.options?.forceCustomEntityStorage)) {
      for (const options of sourceCases) await expect(ids(current.engine, options.filters, options)).rejects.toThrow(TypeError)
    }
  })

  test.each([true, false])('secondary custom-field sources preserve their entity/record scope (explicit alias %s)', async (explicitAlias) => {
    const customFieldSources = [{ entityId: 'auth:profile', table: 'profiles', ...(explicitAlias ? { alias: 'person_profile' } : {}), join: { fromField: 'id', toField: 'user_id' } }]
    for (const current of engines().filter((entry) => !entry.options?.forceCustomEntityStorage)) {
      const result = await current.engine.query<{ id: string }>(entity, {
        tenantId, organizationId, fields: ['id'], decryptEncryptedFields: false, skipAutoReindex: true,
        customFieldSources, filters: { 'cf:secondary_private': { $not: { $ilike: '%Daniel%' } } },
      })
      expect({ engine: current.name, ids: result.items.map((row) => row.id).sort(), total: result.total }).toEqual({ engine: current.name, ids: [identifiers.omega], total: 1 })
    }
  })

  test('duplicate custom-field keys keep base-source precedence in both data and count shapes', async () => {
    for (const current of engines().filter((entry) => !entry.options?.forceCustomEntityStorage)) {
      const result = await current.engine.query<{ id: string }>(entity, {
        tenantId, organizationId, fields: ['id'], decryptEncryptedFields: false, skipAutoReindex: true, includeCustomFields: true,
        customFieldSources: [{ entityId: 'auth:profile', table: 'profiles', alias: 'person_profile', join: { fromField: 'id', toField: 'user_id' } }],
        filters: { 'cf:shared': { $not: { $ilike: '%Daniel%' } } },
      })
      expect({ engine: current.name, ids: result.items.map((row) => row.id).sort(), total: result.total }).toEqual({ engine: current.name, ids: [identifiers.omega], total: 1 })
    }
  })

  test('filter-only source resolution does not expand unrelated custom-field projection or joins', async () => {
    const basic = engines()[0].engine
    executedSql.length = 0
    const result = await basic.query<{ id: string }>(entity, {
      tenantId, organizationId, fields: ['id'], includeCustomFields: false, decryptEncryptedFields: false,
      filters: { 'cf:private': { $not: { $ilike: '%Daniel%' } } },
    })
    expect(result.items.map((row) => row.id)).toEqual([identifiers.omega])
    expect(result.total).toBe(1)
    expect(executedSql.join('\n')).not.toContain('cfv_base_unrelated_')
    for (const row of result.items) expect(Object.keys(row).some((key) => key.includes('unrelated_'))).toBe(false)
  })

  test('filter-only source resolution retains explicitly requested additional custom fields', async () => {
    const basic = engines()[0].engine
    const options: QueryOptions = { tenantId, organizationId, fields: ['id'], includeCustomFields: ['labels'], decryptEncryptedFields: false }
    const negative = await basic.query<Record<string, unknown>>(entity, { ...options, filters: { 'cf:private': { $not: { $ilike: '%Daniel%' } } } })
    const control = await basic.query<Record<string, unknown>>(entity, { ...options, filters: { id: identifiers.omega } })
    expect(negative.items.map((row) => row.id)).toEqual([identifiers.omega])
    expect(control.items).toHaveLength(1)
    const projectedKeys = Object.keys(control.items[0]).filter((key) => key.includes('labels'))
    expect(projectedKeys.length).toBeGreaterThan(0)
    for (const key of projectedKeys) expect(negative.items[0][key]).toEqual(control.items[0][key])
  })

  test('joined encrypted fields use the joined record and entity identity', async () => {
    for (const current of engines().filter((entry) => !entry.options?.forceCustomEntityStorage)) {
      const result = await ids(current.engine, { 'profile.secret': { $not: { $ilike: '%Daniel%' } } }, {
        joins: [{ alias: 'profile', entityId: 'auth:profile', from: { field: 'id' }, to: { field: 'user_id' } }],
      })
      expect(result).toEqual([identifiers.omega])
    }
  })

  test('multi-org isolation preserves orgA record when same entity_id has excluding token in orgB or null org', async () => {
    const basic = engines()[0].engine
    const orgA = randomUUID()
    const orgB = randomUUID()
    const sharedId = randomUUID()
    const nullOrgId = randomUUID()
    try {
      await database.insertInto('users').values([
        { id: sharedId, tenant_id: tenantId, organization_id: orgA, display_name: 'OrgA', secret: ciphertext },
        { id: nullOrgId, tenant_id: tenantId, organization_id: null, display_name: 'NullOrg', secret: ciphertext },
      ]).execute()
      const omegaHashes = tokenizeText('Omega', resolveSearchConfig()).hashes
      const danielHashes = tokenizeText('Daniel', resolveSearchConfig()).hashes
      for (const hash of omegaHashes) {
        await database.insertInto('search_tokens').values([
          { entity_type: entity, entity_id: sharedId, field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: orgA },
          { entity_type: entity, entity_id: nullOrgId, field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: null },
        ]).execute()
      }
      for (const hash of danielHashes) {
        await database.insertInto('search_tokens').values([
          { entity_type: entity, entity_id: sharedId, field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: orgB },
          { entity_type: entity, entity_id: nullOrgId, field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: orgB },
        ]).execute()
      }
      const multiOrgResult = await basic.query<{ id: string }>(entity, {
        tenantId, organizationIds: [orgA, orgB], fields: ['id'], decryptEncryptedFields: false,
        filters: { secret: { $not: { $ilike: '%Daniel%' } } },
      })
      expect(multiOrgResult.items.map((row) => row.id)).toContain(sharedId)
      const withNullResult = await basic.query<{ id: string }>(entity, {
        tenantId, organizationIds: [orgA, orgB, ''], fields: ['id'], decryptEncryptedFields: false,
        filters: { secret: { $not: { $ilike: '%Daniel%' } } },
      })
      expect(withNullResult.items.map((row) => row.id).sort()).toEqual([nullOrgId, sharedId].sort())
    } finally {
      await database.deleteFrom('search_tokens').where('entity_id', 'in', [sharedId, nullOrgId]).execute()
      await database.deleteFrom('users').where('id', 'in', [sharedId, nullOrgId]).execute()
    }
  })

  test('NULL entity_id in search_tokens does not trigger NOT IN NULL trap', async () => {
    const basic = engines()[0].engine
    const danielHashes = tokenizeText('Daniel', resolveSearchConfig()).hashes
    await database.insertInto('search_tokens').values(
      danielHashes.map((hash) => ({
        entity_type: entity, entity_id: null, field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: organizationId,
      })),
    ).execute()
    try {
      const result = await ids(basic, { secret: { $not: { $ilike: '%Daniel%' } } })
      expect(result).toEqual([identifiers.omega])
    } finally {
      await database.deleteFrom('search_tokens').where('entity_id', 'is', null).execute()
    }
  })

  test('EXPLAIN (ANALYZE, FORMAT JSON) shows no correlated SubPlan for GROUP BY/HAVING exclusion', async () => {
    const basic = engines()[0].engine
    const bulkIds: string[] = []
    const danielHashes = tokenizeText('Daniel', resolveSearchConfig()).hashes
    const omegaHashes = tokenizeText('Omega', resolveSearchConfig()).hashes
    try {
      for (let i = 0; i < 20; i += 1) {
        const id = randomUUID()
        bulkIds.push(id)
        await database.insertInto('users').values({ id, tenant_id: tenantId, organization_id: organizationId, display_name: `Bulk ${i}`, secret: ciphertext }).execute()
        const hashes = i < 10 ? danielHashes : omegaHashes
        for (const hash of hashes) {
          await database.insertInto('search_tokens').values({ entity_type: entity, entity_id: id, field: 'secret', token_hash: hash, tenant_id: tenantId, organization_id: organizationId }).execute()
        }
      }
      executedQueries.length = 0
      const result = await basic.query<{ id: string }>(entity, {
        tenantId, organizationId, fields: ['id'], decryptEncryptedFields: false,
        filters: { secret: { $not: { $ilike: '%Daniel%' } } },
      })
      expect(result.items.map((row) => row.id)).toEqual(expect.arrayContaining(bulkIds.slice(10)))
      const exclusionQuery = executedQueries.find((entry) => entry.sql.includes('group by entity_id') && entry.sql.includes('having count(distinct token_hash)'))
      expect(exclusionQuery).toBeDefined()
      const explainResult = await queryPool.query<{ 'QUERY PLAN': unknown[] }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${exclusionQuery!.sql}`,
        [...exclusionQuery!.parameters],
      )
      const planJson = JSON.stringify(explainResult.rows[0]['QUERY PLAN'])
      expect(planJson).toMatch(/\(hashed SubPlan \d+\)/)
      expect(planJson).toMatch(/"Parent Relationship":"SubPlan","Subplan Name":"SubPlan \d+"[^}]*"Actual Loops":1[^}]*"Group Key":\["search_tokens(?:_\d+)?\.entity_id"\]/)
    } finally {
      if (bulkIds.length) {
        await database.deleteFrom('search_tokens').where('entity_id', 'in', bulkIds).execute()
        await database.deleteFrom('users').where('id', 'in', bulkIds).execute()
      }
    }
  })
})

postgresSuite('compact_v2 2-domain HKDF negated text word-slot dedup & encrypted exclusion (#11995)', () => {
  const originalEnv = { ...process.env }
  const compactSchema = `query_negation_v2_${randomUUID().replaceAll('-', '')}`
  const compactTenantId = randomUUID()
  const compactOrgId = randomUUID()
  const dekBytes = Buffer.alloc(32, 0x5a)
  const keySet = deriveSearchTokenKeySet(dekBytes, { tenantId: compactTenantId })

  const idMatchBoth = randomUUID()
  const idOneWordDualDomain = randomUUID()
  const idNonMatch = randomUUID()

  let adminDb: Kysely<Database>
  let compactDb: Kysely<Database>
  let compactPool: Pool

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    clearSearchTokenKeyCache()
    clearSearchTokenDictionaryCache()
    invalidateAllSearchTokenSchemaCaches()

    adminDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
    await sql`create schema ${sql.id(compactSchema)}`.execute(adminDb)
    compactPool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${compactSchema}` })
    compactDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool: compactPool }) })

    const ddls = [
      'create table users (id uuid primary key, tenant_id uuid not null, organization_id uuid, deleted_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(), display_name text, secret text)',
      'create table entity_indexes (id uuid primary key, entity_type text, entity_id text, tenant_id uuid, organization_id uuid, deleted_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(), doc jsonb)',
      'create table entity_index_coverage (entity_type text, tenant_id uuid, organization_id uuid, with_deleted boolean, base_count integer, indexed_count integer, vector_indexed_count integer, refreshed_at timestamptz)',
      'create table custom_field_defs (entity_id text, key text, is_active boolean, kind text, config_json jsonb, tenant_id uuid, organization_id uuid, updated_at timestamptz default now(), deleted_at timestamptz)',
      'create table custom_field_values (id uuid, entity_id text, record_id text, field_key text, tenant_id uuid, organization_id uuid, value_text text, value_multiline text, value_int integer, value_float double precision, value_bool boolean)',
      'create table search_token_entity_types (id smallint generated by default as identity primary key, name text not null unique, created_at timestamptz(6) not null default now())',
      'create table search_token_fields (id integer generated by default as identity primary key, name text not null unique, created_at timestamptz(6) not null default now())',
      'create table search_tokens (token_hash bigint not null, created_at timestamptz(6) not null default now(), tenant_id uuid, organization_id uuid, entity_id uuid not null, field integer not null, entity_type smallint not null, key_version smallint not null default 0)',
    ]
    for (const ddl of ddls) await sql.raw(ddl).execute(compactDb)

    for (const [id, name] of [
      [idMatchBoth, 'Both Words'],
      [idOneWordDualDomain, 'Single Word Dual Domain'],
      [idNonMatch, 'Unrelated Omega'],
    ] as const) {
      await compactDb.insertInto('users').values({
        id,
        tenant_id: compactTenantId,
        organization_id: compactOrgId,
        display_name: name,
        secret: ciphertext,
      }).execute()
      await compactDb.insertInto('entity_indexes').values({
        id: randomUUID(),
        entity_type: entity,
        entity_id: id,
        tenant_id: compactTenantId,
        organization_id: compactOrgId,
        doc: JSON.stringify({ display_name: name, secret: ciphertext }),
      }).execute()
    }
    await compactDb.insertInto('entity_index_coverage').values({
      entity_type: entity,
      tenant_id: compactTenantId,
      organization_id: compactOrgId,
      with_deleted: false,
      base_count: 3,
      indexed_count: 3,
      vector_indexed_count: 0,
      refreshed_at: new Date(),
    }).execute()

    const entityTypeId = await ensureSearchTokenEntityTypeId(compactDb, entity)
    const fieldIds = await ensureSearchTokenFieldIds(compactDb, ['secret'])
    const secretFieldId = fieldIds.get('secret')!

    const insertToken = async (recordId: string, word: string, domain: 'plaintext' | 'encrypted') => {
      const material = domain === 'encrypted' ? keySet.encrypted : keySet.plaintext
      const { hash, keyVersion } = hashSearchToken(word, material)
      await compactDb.insertInto('search_tokens').values({
        token_hash: hash,
        tenant_id: compactTenantId,
        organization_id: compactOrgId,
        entity_id: recordId,
        entity_type: entityTypeId,
        field: secretFieldId,
        key_version: keyVersion,
      }).execute()
    }

    // 1. idMatchBoth has encrypted-domain hashes for BOTH "daniel" and "harris" -> MUST be excluded.
    await insertToken(idMatchBoth, 'daniel', 'encrypted')
    await insertToken(idMatchBoth, 'harris', 'encrypted')

    // 2. idOneWordDualDomain has ONLY word 0 ("daniel") under BOTH plaintext AND encrypted domains
    //    (2 distinct token_hashes for 1 word). Word-slot CASE dedup MUST keep it for 2-word NOT ILIKE
    //    '%daniel harris%' and exclude it for single-word NOT ILIKE '%daniel%'.
    await insertToken(idOneWordDualDomain, 'daniel', 'plaintext')
    await insertToken(idOneWordDualDomain, 'daniel', 'encrypted')

    // 3. idNonMatch has encrypted-domain hash for "omega" -> MUST be kept for both queries.
    await insertToken(idNonMatch, 'omega', 'encrypted')
  })

  afterAll(async () => {
    process.env = { ...originalEnv }
    clearSearchTokenKeyCache()
    clearSearchTokenDictionaryCache()
    invalidateAllSearchTokenSchemaCaches()
    if (compactDb) await compactDb.destroy()
    if (adminDb) {
      await sql`drop schema if exists ${sql.id(compactSchema)} cascade`.execute(adminDb)
      await adminDb.destroy()
    }
  })

  beforeEach(() => {
    clearColumnExistsCache()
    clearBaseTableExistsCache()
    clearSearchTokenPresenceCache()
    clearSearchTokenDictionaryCache()
    invalidateAllSearchTokenSchemaCaches()
  })

  function compactEngines() {
    const manager = {
      getKysely: () => compactDb,
      getMetadata: () => ({
        find: (name: string) => (name === 'User' ? { tableName: 'users' } : undefined),
        getAll: () => [{ tableName: 'users' }],
      }),
    } as unknown as EntityManager
    const dekB64 = dekBytes.toString('base64')
    const encryptionResolver = () => ({
      isEnabled: () => true,
      getEncryptedFieldNames: async () => ['secret'],
      getDek: async () => ({ key: dekB64 }),
      getReadDeks: async () => [{ key: dekB64 }],
    })
    const basic = new BasicQueryEngine(manager, () => compactDb, encryptionResolver)
    const hybrid = new HybridQueryEngine(manager, basic, undefined, undefined, encryptionResolver)
    return [
      { name: 'basic', engine: basic },
      { name: 'hybrid', engine: hybrid },
    ]
  }

  test('excludes encrypted-domain matches and deduplicates 2-domain hashes of 1 word into 1 CASE word slot', async () => {
    for (const current of compactEngines()) {
      const twoWord = await current.engine.query<{ id: string }>(entity, {
        tenantId: compactTenantId,
        organizationId: compactOrgId,
        fields: ['id'],
        decryptEncryptedFields: false,
        skipAutoReindex: true,
        filters: { secret: { $not: { $ilike: '%daniel harris%' } } },
      })
      expect({ engine: current.name, ids: twoWord.items.map((r) => r.id).sort() }).toEqual({
        engine: current.name,
        ids: [idOneWordDualDomain, idNonMatch].sort(),
      })

      const oneWord = await current.engine.query<{ id: string }>(entity, {
        tenantId: compactTenantId,
        organizationId: compactOrgId,
        fields: ['id'],
        decryptEncryptedFields: false,
        skipAutoReindex: true,
        filters: { secret: { $not: { $ilike: '%daniel%' } } },
      })
      expect({ engine: current.name, ids: oneWord.items.map((r) => r.id).sort() }).toEqual({
        engine: current.name,
        ids: [idNonMatch],
      })
    }
  })
})
