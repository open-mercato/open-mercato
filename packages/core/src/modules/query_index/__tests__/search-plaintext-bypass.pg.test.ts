/** @jest-environment node */
/**
 * Real-Postgres tests for Phase 1 (#11831):
 * Verifies HybridQueryEngine and BasicQueryEngine with OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=false:
 * 1. Plaintext enumFields (`status`) and literalSearchFields (`order_number` suffix & separator)
 *    bypass `search_tokens` via direct SQL `ILIKE`.
 * 2. Runtime `encryption_maps` (with or without `hashField`) and `custom_field_defs.config_json.encrypted=true`
 *    disable the bypass and force `search_tokens` (0 ciphertext ILIKE matches).
 * 3. Non-prefix-pruning query tokenization on `longTextFields` (`description`: `"anna annabelle"`).
 * 4. `meta.ciphertextSearchWarnings` survives encrypted equality diagnostics without leaking tenant/org/search terms.
 */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { BasicQueryEngine, clearEncryptedLikeFieldsCache } from '@open-mercato/shared/lib/query/engine'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { clearSearchFieldPolicyCache } from '@open-mercato/shared/lib/search/fieldPolicy'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { tokenizeIndexField } from '@open-mercato/shared/lib/search/tokenize'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { HybridQueryEngine, clearBaseColumnsCache, clearBaseTableExistsCache } from '../lib/engine'
import salesSearchConfig from '../../sales/search'
import customersSearchConfig from '../../customers/search'

const databaseUrl = process.env.OM_SEARCH_TOKENS_PG_URL
const describePostgres = databaseUrl ? describe : describe.skip

const SALES_ORDER = 'sales:sales_order'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

describePostgres('Phase 1 HybridQueryEngine & BasicQueryEngine plaintext bypass on PostgreSQL (#11831)', () => {
  const originalEnv = { ...process.env }
  let previousConfigs: ReturnType<typeof getSearchModuleConfigs>
  let pool: Pool
  let db: Kysely<any>
  let schema: string

  const order1 = randomUUID()
  const order2 = randomUUID()
  const order3 = randomUUID()

  async function seedTokens(
    entityType: string,
    entityId: string,
    field: string,
    text: string,
    enablePartials = true,
  ) {
    const cfg = resolveSearchConfig()
    const { hashes } = tokenizeIndexField(text, cfg, { enablePartials })
    if (!hashes.length) return
    await db
      .insertInto('search_tokens')
      .values(
        hashes.map((tokenHash) => ({
          id: randomUUID(),
          entity_type: entityType,
          entity_id: entityId,
          field,
          token_hash: tokenHash,
          tenant_id: TENANT_ID,
          organization_id: ORG_ID,
        })),
      )
      .execute()
  }

  function buildEngines(encryptedFields: string[]) {
    const em = { getKysely: () => db } as unknown as EntityManager
    const service = {
      getEncryptedFieldNames: async (entity: string) => (entity === SALES_ORDER ? encryptedFields : []),
      getEncryptedFieldNamesBatch: async (entities: readonly string[]) =>
        new Map(entities.map((entity) => [entity, entity === SALES_ORDER ? encryptedFields : []] as const)),
    } as any
    const basic = new BasicQueryEngine(em, undefined, () => service)
    const hybrid = new HybridQueryEngine(em, basic, undefined, undefined, () => service)
    return { basic, hybrid }
  }

  beforeAll(async () => {
    previousConfigs = getSearchModuleConfigs()
    process.env.OM_SEARCH_ENABLED = 'true'
    process.env.OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS = 'false'
    registerSearchModuleConfigs([salesSearchConfig, customersSearchConfig])
    clearSearchFieldPolicyCache()

    schema = `plaintext_bypass_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) })

    await sql`create table sales_orders (
      id uuid primary key,
      order_number text not null,
      status text not null,
      description text,
      tenant_id uuid not null,
      organization_id uuid not null,
      deleted_at timestamptz
    )`.execute(db)

    await sql`create table entity_indexes (
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      doc jsonb not null,
      deleted_at timestamptz
    )`.execute(db)

    await sql`create table entity_index_coverage (
      entity_type text not null,
      tenant_id uuid,
      organization_id uuid,
      base_count int not null default 0,
      indexed_count int not null default 0,
      updated_at timestamptz not null default now()
    )`.execute(db)

    await sql`insert into entity_index_coverage (entity_type, tenant_id, organization_id, base_count, indexed_count) values
      (${SALES_ORDER}, ${TENANT_ID}::uuid, ${ORG_ID}::uuid, 3, 3)
    `.execute(db)

    await sql`create table search_tokens (
      id uuid primary key,
      entity_type text not null,
      entity_id text not null,
      field text not null,
      token_hash text not null,
      token text,
      tenant_id uuid,
      organization_id uuid
    )`.execute(db)

    await sql`create table custom_field_defs (
      id uuid primary key,
      entity_id text not null,
      key text not null,
      kind text not null,
      config_json jsonb,
      is_active boolean not null default true,
      tenant_id uuid,
      organization_id uuid,
      updated_at timestamptz not null default now(),
      deleted_at timestamptz
    )`.execute(db)

    await sql`create table custom_field_values (
      id uuid primary key,
      entity_id text not null,
      record_id text not null,
      field_key text not null,
      value_text text,
      value_multiline text,
      tenant_id uuid,
      organization_id uuid,
      deleted_at timestamptz
    )`.execute(db)

    await sql`insert into sales_orders (id, order_number, status, description, tenant_id, organization_id) values
      (${order1}::uuid, 'ORDER-20261207', 'pending_review', 'Anna and Annabelle approved the shipment', ${TENANT_ID}::uuid, ${ORG_ID}::uuid),
      (${order2}::uuid, 'ZK 1/2026', 'completed', 'Annabelle approved the shipment', ${TENANT_ID}::uuid, ${ORG_ID}::uuid),
      (${order3}::uuid, 'v1:ciphertext-envelope-9999', 'v1:ciphertext-status-xyz', 'Encrypted order notes', ${TENANT_ID}::uuid, ${ORG_ID}::uuid)
    `.execute(db)

    await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc) values
      (${SALES_ORDER}, ${order1}, ${ORG_ID}::uuid, ${TENANT_ID}::uuid, ${JSON.stringify({ id: order1, order_number: 'ORDER-20261207', status: 'pending_review', description: 'Anna and Annabelle approved the shipment' })}::jsonb),
      (${SALES_ORDER}, ${order2}, ${ORG_ID}::uuid, ${TENANT_ID}::uuid, ${JSON.stringify({ id: order2, order_number: 'ZK 1/2026', status: 'completed', description: 'Annabelle approved the shipment' })}::jsonb),
      (${SALES_ORDER}, ${order3}, ${ORG_ID}::uuid, ${TENANT_ID}::uuid, ${JSON.stringify({ id: order3, order_number: 'v1:ciphertext-envelope-9999', status: 'v1:ciphertext-status-xyz', description: 'Encrypted order notes' })}::jsonb)
    `.execute(db)

    // Intentionally insert NO search_tokens for plaintext order_number/status on order1 & order2
    // so plaintext bypass MUST use direct SQL ILIKE to find them.
    // Insert search_tokens for order3's encrypted order_number ("SECRET-42") and whole-word-only description tokens.
    await seedTokens(SALES_ORDER, order3, 'order_number', 'SECRET-42', true)
    await seedTokens(SALES_ORDER, order1, 'description', 'Anna and Annabelle approved the shipment', false)
    await seedTokens(SALES_ORDER, order2, 'description', 'Annabelle approved the shipment', false)

    // Custom field defs: one encrypted, one plaintext multiline
    await sql`insert into custom_field_defs (id, entity_id, key, kind, config_json, is_active, tenant_id, organization_id) values
      (${randomUUID()}::uuid, ${SALES_ORDER}, 'secret_ref', 'text', '{"encrypted":true}'::jsonb, true, ${TENANT_ID}::uuid, ${ORG_ID}::uuid),
      (${randomUUID()}::uuid, ${SALES_ORDER}, 'internal_notes', 'multiline', '{}'::jsonb, true, ${TENANT_ID}::uuid, ${ORG_ID}::uuid)
    `.execute(db)

    await sql`insert into custom_field_values (id, entity_id, record_id, field_key, value_text, value_multiline, tenant_id, organization_id) values
      (${randomUUID()}::uuid, ${SALES_ORDER}, ${order3}, 'secret_ref', 'v1:encrypted-cf-value', null, ${TENANT_ID}::uuid, ${ORG_ID}::uuid),
      (${randomUUID()}::uuid, ${SALES_ORDER}, ${order1}, 'internal_notes', null, 'Anna and Annabelle note', ${TENANT_ID}::uuid, ${ORG_ID}::uuid),
      (${randomUUID()}::uuid, ${SALES_ORDER}, ${order2}, 'internal_notes', null, 'Annabelle only note', ${TENANT_ID}::uuid, ${ORG_ID}::uuid)
    `.execute(db)

    await seedTokens(SALES_ORDER, order3, 'cf:secret_ref', 'classified-token', true)
    await seedTokens(SALES_ORDER, order1, 'cf:internal_notes', 'Anna and Annabelle note', false)
    await seedTokens(SALES_ORDER, order2, 'cf:internal_notes', 'Annabelle only note', false)
  })

  beforeEach(() => {
    clearSearchTokenPresenceCache()
    clearEncryptedLikeFieldsCache()
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
  })

  afterAll(async () => {
    process.env = originalEnv
    registerSearchModuleConfigs(previousConfigs)
    clearSearchFieldPolicyCache()
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  it('matches plaintext order_number suffix/separator and status via SQL ILIKE on both engines with flag off', async () => {
    const { basic, hybrid } = buildEngines([])

    for (const engine of [basic, hybrid]) {
      const suffix = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'order_number', op: 'ilike', value: '%1207%' }],
      })
      expect(suffix.items.map((row) => row.id)).toEqual([order1])

      const separator = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'order_number', op: 'ilike', value: '%ZK 1/2026%' }],
      })
      expect(separator.items.map((row) => row.id)).toEqual([order2])

      const status = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'status', op: 'ilike', value: '%pending%' }],
      })
      expect(status.items.map((row) => row.id)).toEqual([order1])
    }
  })

  it('switches back to search_tokens when order_number is marked encrypted in encryption_maps', async () => {
    const { basic, hybrid } = buildEngines(['order_number'])

    for (const engine of [basic, hybrid]) {
      // Raw ciphertext substring must NOT match via SQL ILIKE
      const ciphertextProbe = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'order_number', op: 'ilike', value: '%ciphertext-envelope%' }],
      })
      expect(ciphertextProbe.items).toEqual([])

      // Tokenized plaintext value DOES match via search_tokens
      const tokenHit = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'order_number', op: 'ilike', value: '%SECRET-42%' }],
      })
      expect(tokenHit.items.map((row) => row.id)).toEqual([order3])
    }
  })

  it('keeps encrypted custom fields on search_tokens and preserves non-prefix-pruning on long-text fields', async () => {
    const { basic, hybrid } = buildEngines(['description'])

    for (const engine of [basic, hybrid]) {
      // Encrypted cf:secret_ref must NOT match raw ciphertext via ILIKE, MUST match via search_tokens
      const cfCipherProbe = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'cf:secret_ref', op: 'ilike', value: '%encrypted-cf-value%' }],
      })
      expect(cfCipherProbe.items).toEqual([])

      const cfTokenHit = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'cf:secret_ref', op: 'ilike', value: '%classified-token%' }],
      })
      expect(cfTokenHit.items.map((row) => row.id)).toEqual([order3])

      // Long-text description ("anna annabelle") must match ONLY order1 (has both words), NOT order2
      const longText = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'description', op: 'ilike', value: '%anna annabelle%' }],
      })
      expect(longText.items.map((row) => row.id)).toEqual([order1])
    }
  })

  it('preserves meta.ciphertextSearchWarnings on encrypted like fallback without leaking sensitive values', async () => {
    const { hybrid } = buildEngines(['order_number'])
    const result = await hybrid.query(SALES_ORDER, {
      fields: ['id'],
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      filters: [{ field: 'order_number', op: 'ilike', value: '%ab%' }],
    })
    const warnings = result.meta?.ciphertextSearchWarnings ?? []
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings[0]).toMatchObject({
      entity: SALES_ORDER,
      field: 'order_number',
      reason: 'no-indexable-tokens',
    })
    const serialized = JSON.stringify(warnings)
    expect(serialized).not.toContain('%ab%')
    expect(serialized).not.toContain(TENANT_ID)
    expect(serialized).not.toContain(ORG_ID)
  })

  it('bypasses search_tokens onto plaintext ILIKE during a KMS outage without throwing EncryptionUnavailableError', async () => {
    const em = { getKysely: () => db } as unknown as EntityManager
    const failingEncryptionService = {
      isEnabled: () => true,
      getEncryptedFieldNames: async () => [],
      getEncryptedFieldNamesBatch: async (entities: readonly string[]) =>
        new Map(entities.map((entity) => [entity, [] as string[]] as const)),
      getTenantDek: async () => {
        throw new Error('KMS unreachable during outage')
      },
      getTenantReadDeks: async () => {
        throw new Error('KMS unreachable during outage')
      },
    } as any
    const basic = new BasicQueryEngine(em, undefined, () => failingEncryptionService)
    const hybrid = new HybridQueryEngine(em, basic, undefined, undefined, () => failingEncryptionService)

    for (const engine of [basic, hybrid]) {
      const statusHit = await engine.query(SALES_ORDER, {
        fields: ['id'],
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        filters: [{ field: 'status', op: 'ilike', value: '%pending_review%' }],
      })
      expect(statusHit.items.map((row) => row.id)).toEqual([order1])
    }
  })
})
