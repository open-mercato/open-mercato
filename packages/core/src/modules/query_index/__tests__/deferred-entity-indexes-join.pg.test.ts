/** @jest-environment node */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { sql, type CompiledQuery, type Kysely } from 'kysely'
import type { StartedTestContainer } from 'testcontainers'
import { CustomerEntity, CustomerPersonProfile } from '@open-mercato/core/modules/customers/data/entities'
import { CustomFieldDef, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { encryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { queryExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import { SortDir, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { EntityIndexCoverage, EntityIndexRow } from '../data/entities'
import { clearBaseColumnsCache, clearBaseTableExistsCache, HybridQueryEngine } from '../lib/engine'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const PRODUCT_ENTITY = 'deferred_test:deferred_product'
const ORGLESS_ENTITY = 'deferred_test:deferred_orgless_role'
const EXPLAIN_ENTITY = 'deferred_test:deferred_explain_product'
const CUSTOMER_ENTITY = 'customers:customer_entity'
const PERSON_PROFILE = 'customers:customer_person_profile'

type ExplainPlanNode = {
  'Node Type': string
  'Relation Name'?: string
  'Sort Method'?: string
  'Actual Rows'?: number
  'Temp Written Blocks'?: number
  Plans?: ExplainPlanNode[]
}

function collectPlanNodes(root: ExplainPlanNode): ExplainPlanNode[] {
  const out: ExplainPlanNode[] = [root]
  for (const child of root.Plans ?? []) {
    out.push(...collectPlanNodes(child))
  }
  return out
}

function findFirstNodeByType(root: ExplainPlanNode, nodeType: string): ExplainPlanNode | null {
  if (root['Node Type'] === nodeType) return root
  for (const child of root.Plans ?? []) {
    const match = findFirstNodeByType(child, nodeType)
    if (match) return match
  }
  return null
}

function captureDataShapes(engine: HybridQueryEngine): string[] {
  const shapes: string[] = []
  const proto = engine as unknown as {
    captureSqlTiming: (...args: any[]) => Promise<unknown>
  }
  const orig = proto.captureSqlTiming.bind(engine)
  jest.spyOn(proto, 'captureSqlTiming').mockImplementation(async (...args: any[]) => {
    const [label, , , meta] = args
    if (label === 'query:sql:data' && meta && typeof meta.dataShape === 'string') {
      shapes.push(meta.dataShape)
    }
    return orig(...args)
  })
  return shapes
}

describeWithPostgres('HybridQueryEngine deferred LEFT JOIN entity_indexes on PostgreSQL (#14404)', () => {
  jest.setTimeout(180_000)

  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'deferred_join_test',
        POSTGRES_USER: 'deferred_join_test',
        POSTGRES_PASSWORD: 'deferred_join_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      entities: [
        CustomerEntity,
        CustomerPersonProfile,
        CustomFieldDef,
        EncryptionMap,
        EntityIndexCoverage,
        EntityIndexRow,
      ],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'deferred_join_test',
      user: 'deferred_join_test',
      password: 'deferred_join_test',
    })
    await orm.schema.create()

    const db = orm.em.getKysely() as unknown as Kysely<any>
    // Ensure entity_indexes.doc is jsonb (matching production migrations) so jsonb_typeof works.
    await sql`alter table entity_indexes alter column doc type jsonb using doc::jsonb`.execute(db)

    await sql`
      create table if not exists custom_entities (
        id serial primary key,
        entity_id text not null,
        is_active boolean not null default true
      )
    `.execute(db)

    await sql`
      create table deferred_products (
        id uuid primary key,
        tenant_id uuid not null,
        organization_id uuid,
        deleted_at timestamptz,
        title text,
        subtitle text,
        sku text,
        rank_num int,
        secret_note text,
        created_at timestamptz not null default now()
      )
    `.execute(db)

    await sql`
      create index deferred_products_tenant_org_title_id_idx
      on deferred_products (tenant_id, organization_id, title, id)
      where deleted_at is null
    `.execute(db)

    await sql`
      create table deferred_orgless_roles (
        id uuid primary key,
        tenant_id uuid not null,
        deleted_at timestamptz,
        name text not null
      )
    `.execute(db)

    await sql`
      create table deferred_explain_products (
        id uuid primary key,
        tenant_id uuid not null,
        organization_id uuid not null,
        deleted_at timestamptz,
        title text not null,
        category text not null,
        sku text not null
      )
    `.execute(db)

    await sql`
      create index deferred_explain_products_tenant_org_title_id_idx
      on deferred_explain_products (tenant_id, organization_id, title, id)
      where deleted_at is null
    `.execute(db)
  }, 120_000)

  beforeEach(() => {
    clearBaseColumnsCache()
    clearBaseTableExistsCache()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  test('parity matrix: Path A, Path B1, narrow fields, fallbacks, ordering, inlineListCount, decryption, soft-delete, and multi-org scoping', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'true',
      OM_LIST_COUNT_CAP: '0',
      FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES: 'true',
    })

    try {
      const em = orm.em.fork()
      const db = em.getKysely() as unknown as Kysely<any>

      const tenantId = randomUUID()
      const otherTenantId = randomUUID()
      const orgA = randomUUID()
      const orgB = randomUUID()
      const kms = createDerivedKeyKmsService('deferred-join-parity-fixture')
      const dek = (await kms.getTenantDek(tenantId))!

      em.create(EncryptionMap, {
        entityId: PRODUCT_ENTITY,
        tenantId,
        organizationId: orgA,
        fieldsJson: [{ field: 'secretNote' }],
      })
      em.create(CustomFieldDef, {
        entityId: PRODUCT_ENTITY,
        key: 'color',
        kind: 'text',
        tenantId,
        organizationId: orgA,
        isActive: true,
      })
      em.create(CustomFieldDef, {
        entityId: PRODUCT_ENTITY,
        key: 'weight',
        kind: 'integer',
        tenantId,
        organizationId: orgA,
        isActive: true,
      })
      em.create(CustomFieldDef, {
        entityId: PRODUCT_ENTITY,
        key: 'secret_cf',
        kind: 'text',
        tenantId,
        organizationId: orgA,
        isActive: true,
      })
      await em.flush()

      type SeedProduct = {
        id: string
        tenantId: string
        organizationId: string | null
        deletedAt?: Date | null
        title: string | null
        subtitle: string | null
        sku: string
        rankNum: number
        secretNotePlain: string | null
        indexDoc?: Record<string, unknown> | null
        indexDeletedAt?: Date | null
      }

      const id1 = '10000000-0000-4000-8000-000000000001'
      const id2 = '10000000-0000-4000-8000-000000000002'
      const id3 = '10000000-0000-4000-8000-000000000003'
      const id4 = '10000000-0000-4000-8000-000000000004'
      const id5 = '10000000-0000-4000-8000-000000000005'
      const id6 = '10000000-0000-4000-8000-000000000006'
      const idSoftBase = '10000000-0000-4000-8000-000000000007'
      const idSoftEi = '10000000-0000-4000-8000-000000000008'
      const idOrgB = '10000000-0000-4000-8000-000000000009'
      const idNullOrg = '10000000-0000-4000-8000-000000000010'
      const idOtherTenant = '10000000-0000-4000-8000-000000000011'

      const encryption = new TenantDataEncryptionService(em, { kms })
      const encCf = async (value: string) => await encryptCustomFieldValue(value, tenantId, encryption)
      const encBase = (value: string | null) => (value === null ? null : encryptWithAesGcm(value, dek.key).value)

      const seeded: SeedProduct[] = [
        {
          id: id1, tenantId, organizationId: orgA, title: 'Alpha', subtitle: 'Sub-1', sku: 'SKU-01', rankNum: 2,
          secretNotePlain: 'top-secret-1',
          indexDoc: { 'cf:color': 'crimson', 'cf:weight': 100, 'cf:secret_cf': await encCf('cf-sec-1'), extra_doc_tag: 'featured' },
        },
        {
          // Tie on title='Alpha' to verify id tie-break ordering
          id: id2, tenantId, organizationId: orgA, title: 'Alpha', subtitle: 'Sub-2', sku: 'SKU-02', rankNum: 1,
          secretNotePlain: 'top-secret-2',
          indexDoc: { 'cf:color': 'amber', 'cf:weight': 20, 'cf:secret_cf': await encCf('cf-sec-2') },
        },
        {
          // Null title to exercise fallbackFields COALESCE(title, subtitle)
          id: id3, tenantId, organizationId: orgA, title: null, subtitle: 'Beta', sku: 'SKU-03', rankNum: 2,
          secretNotePlain: 'top-secret-3',
          indexDoc: { 'cf:color': 'emerald', 'cf:weight': 5, 'cf:secret_cf': await encCf('cf-sec-3') },
        },
        {
          id: id4, tenantId, organizationId: orgA, title: 'Delta', subtitle: 'Sub-4', sku: 'SKU-04', rankNum: 3,
          secretNotePlain: null,
          // Deliberately missing entity_indexes row -> cf:* must hydrate as null
          indexDoc: null,
        },
        {
          id: id5, tenantId, organizationId: orgA, title: 'Echo', subtitle: 'Sub-5', sku: 'SKU-05', rankNum: 4,
          secretNotePlain: 'top-secret-5',
          indexDoc: { 'cf:color': 'cobalt', 'cf:weight': 300, 'cf:secret_cf': await encCf('cf-sec-5') },
        },
        {
          id: id6, tenantId, organizationId: orgA, title: 'Foxtrot', subtitle: 'Sub-6', sku: 'SKU-06', rankNum: 5,
          secretNotePlain: 'top-secret-6',
          indexDoc: { 'cf:color': 'crimson', 'cf:weight': 42, 'cf:secret_cf': await encCf('cf-sec-6') },
        },
        {
          // Soft-deleted base row
          id: idSoftBase, tenantId, organizationId: orgA, deletedAt: new Date('2026-01-01T00:00:00Z'),
          title: 'Archived', subtitle: 'Sub-7', sku: 'SKU-07', rankNum: 6,
          secretNotePlain: 'top-secret-7',
          indexDoc: { 'cf:color': 'slate', 'cf:weight': 7 },
        },
        {
          // Live base row with soft-deleted entity_indexes row
          id: idSoftEi, tenantId, organizationId: orgA, title: 'GhostIndex', subtitle: 'Sub-8', sku: 'SKU-08', rankNum: 7,
          secretNotePlain: 'top-secret-8',
          indexDoc: { 'cf:color': 'ghost', 'cf:weight': 8 },
          indexDeletedAt: new Date('2026-01-02T00:00:00Z'),
        },
        {
          // Second organization in same tenant
          id: idOrgB, tenantId, organizationId: orgB, title: 'GammaOrgB', subtitle: 'Sub-B', sku: 'SKU-B1', rankNum: 2,
          secretNotePlain: null,
          indexDoc: { 'cf:color': 'violet', 'cf:weight': 15 },
        },
        {
          // Null organization_id in same tenant (ei join requires ei.organization_id = b.organization_id IS NOT NULL -> null cf:*)
          id: idNullOrg, tenantId, organizationId: null, title: 'NullOrgItem', subtitle: 'Sub-N', sku: 'SKU-N1', rankNum: 9,
          secretNotePlain: null,
          indexDoc: { 'cf:color': 'should-not-join', 'cf:weight': 99 },
        },
        {
          // Different tenant (must never leak)
          id: idOtherTenant, tenantId: otherTenantId, organizationId: orgA, title: 'AlphaOtherTenant', subtitle: 'Sub-X', sku: 'SKU-X1', rankNum: 0,
          secretNotePlain: null,
          indexDoc: { 'cf:color': 'crimson', 'cf:weight': 1 },
        },
      ]

      for (const row of seeded) {
        await db.insertInto('deferred_products').values({
          id: row.id,
          tenant_id: row.tenantId,
          organization_id: row.organizationId,
          deleted_at: row.deletedAt ?? null,
          title: row.title,
          subtitle: row.subtitle,
          sku: row.sku,
          rank_num: row.rankNum,
          secret_note: row.tenantId === tenantId && row.organizationId === orgA
            ? encBase(row.secretNotePlain)
            : row.secretNotePlain,
        }).execute()

        if (row.indexDoc !== null && row.indexDoc !== undefined) {
          await sql`
            insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc, deleted_at, created_at, updated_at)
            values (${PRODUCT_ENTITY}, ${row.id}, ${row.organizationId}, ${row.tenantId}, ${JSON.stringify(row.indexDoc)}::jsonb, ${row.indexDeletedAt ?? null}, now(), now())
          `.execute(db)
        }
      }

      const fallback = {
        query: jest.fn(async () => {
          throw new Error('[internal] HybridQueryEngine must handle parity fixture without fallback')
        }),
      }
      const engine = new HybridQueryEngine(
        em,
        fallback as unknown as BasicQueryEngine,
        undefined,
        undefined,
        () => encryption,
      )
      const shapes = captureDataShapes(engine)

      // Helper running an explicit legacy-shaped SQL query (flat pre-LIMIT LEFT JOIN entity_indexes)
      // on the same PostgreSQL database for exact parity verification.
      const runLegacyReference = async (opts: {
        orgIds?: Array<string | null>
        withDeleted?: boolean
        orderSql: string
        limit: number
        offset: number
      }) => {
        const orgIds = opts.orgIds ?? [orgA]
        const nonNullOrgs = orgIds.filter((v): v is string => v !== null)
        const includeNullOrg = orgIds.includes(null)
        const orgClause = includeNullOrg
          ? (nonNullOrgs.length
            ? sql`(b.organization_id = any(${nonNullOrgs}::uuid[]) or b.organization_id is null)`
            : sql`b.organization_id is null`)
          : sql`b.organization_id = any(${nonNullOrgs}::uuid[])`
        const delBase = opts.withDeleted ? sql`true` : sql`b.deleted_at is null`
        const delEi = opts.withDeleted ? sql`true` : sql`ei.deleted_at is null`

        const rowsRes = await sql<Record<string, unknown>>`
          select
            b.id,
            b.title,
            b.subtitle,
            b.sku,
            b.rank_num,
            coalesce(ei.doc -> 'cf:color', ei.doc -> 'color') as cf_color,
            coalesce(ei.doc -> 'cf:weight', ei.doc -> 'weight') as cf_weight
          from deferred_products as b
          left join entity_indexes as ei
            on ei.entity_type = ${PRODUCT_ENTITY}
           and ei.entity_id = (b.id::text)
           and ei.organization_id = b.organization_id
           and ei.organization_id is not null
           and ei.tenant_id = b.tenant_id
           and ei.tenant_id is not null
           and ${delEi}
          where b.tenant_id = ${tenantId}::uuid
            and ${orgClause}
            and ${delBase}
          order by ${sql.raw(opts.orderSql)}
          limit ${opts.limit} offset ${opts.offset}
        `.execute(db)

        const totalRes = await sql<{ count: string }>`
          select count(*)::text as count
          from deferred_products as b
          where b.tenant_id = ${tenantId}::uuid
            and ${orgClause}
            and ${delBase}
        `.execute(db)
        return { rows: rowsRes.rows, total: Number(totalRes.rows[0].count) }
      }

      // 1. Single-column & multi-column sorts (ASC/DESC, tie-break on id, fallbackFields COALESCE) + unsorted set parity
      const singleSortA = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'title', 'sku'],
        sort: [{ field: 'title', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 4 },
        skipAutoReindex: true,
      })
      const refSingleA = await runLegacyReference({ orderSql: 'b.title asc, b.id asc', limit: 4, offset: 0 })
      expect(shapes.at(-1)).toBe('pruned')
      expect(singleSortA.total).toBe(refSingleA.total)
      expect(singleSortA.items.map((r) => r.id)).toEqual(refSingleA.rows.map((r) => r.id))

      const multiSortB1 = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'title', 'rank_num', 'cf:color'],
        includeCustomFields: ['color'],
        sort: [
          { field: 'rank_num', dir: SortDir.Desc },
          { field: 'title', dir: SortDir.Asc, fallbackFields: ['subtitle'] },
        ],
        page: { page: 1, pageSize: 5 },
        skipAutoReindex: true,
      })
      const refMultiB1 = await runLegacyReference({
        orderSql: 'b.rank_num desc, coalesce(b.title, b.subtitle) asc, b.id asc',
        limit: 5,
        offset: 0,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(multiSortB1.total).toBe(refMultiB1.total)
      expect(multiSortB1.items.map((r) => ({ id: r.id, cf_color: r.cf_color }))).toEqual(
        refMultiB1.rows.map((r) => ({ id: r.id, cf_color: r.cf_color })),
      )

      // Unsorted parity (set-equivalence, no ORDER BY)
      const unsortedB1 = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        page: { page: 1, pageSize: 20 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(unsortedB1.total).toBe(7)
      expect(new Set(unsortedB1.items.map((r) => r.id))).toEqual(new Set([id1, id2, id3, id4, id5, id6, idSoftEi]))

      // 2. Path A readIds batching via queryExportContinuation
      const readIdsSpy = jest.fn(async (_db: unknown, _builder: unknown, _col: string, run: () => Promise<string[]>) => run())
      const exported = await queryExportContinuation<{ id: string }>(
        engine,
        PRODUCT_ENTITY,
        {
          tenantId,
          organizationId: orgA,
          fields: ['id'],
          decryptEncryptedFields: false,
          sort: [{ field: 'sku', dir: SortDir.Asc }],
          page: { page: 1, pageSize: 3 },
          skipAutoReindex: true,
        },
        { allowPageOne: true, readIds: readIdsSpy },
      )
      expect(shapes.at(-1)).toBe('pruned')
      expect(readIdsSpy).toHaveBeenCalledTimes(1)
      expect(exported.items.map((r) => r.id)).toEqual([id1, id2, id3])

      // 3. Path B1 narrow opts.fields: cf-only & mixed base+cf without id/org/tenant, plus missing entity_indexes -> null
      const cfOnlyNarrow = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['cf:color'],
        includeCustomFields: ['color'],
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 4 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(cfOnlyNarrow.items).toEqual([
        { cf_color: 'crimson' },
        { cf_color: 'amber' },
        { cf_color: 'emerald' },
        { cf_color: null }, // id4 has no entity_indexes row
      ])
      for (const item of cfOnlyNarrow.items) {
        expect(Object.keys(item)).toEqual(['cf_color'])
      }

      const mixedNarrow = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['title', 'cf:color'],
        includeCustomFields: ['color'],
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 4 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(mixedNarrow.items).toEqual([
        { title: 'Alpha', cf_color: 'crimson' },
        { title: 'Alpha', cf_color: 'amber' },
        { title: null, cf_color: 'emerald' },
        { title: 'Delta', cf_color: null },
      ])

      // 4. Fallback cases (all stay on 'legacy')
      const cfFilterRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        filters: { 'cf:color': { $eq: 'crimson' } },
        sort: [{ field: 'id', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(cfFilterRes.items.map((r) => r.id)).toEqual([id1, id6])

      const cfTextSortRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        sort: [{ field: 'cf:color', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(cfTextSortRes.items.slice(0, 5).map((r) => r.cf_color)).toEqual([
        'amber', 'cobalt', 'crimson', 'crimson', 'emerald',
      ])

      const cfNumericSortRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:weight'],
        includeCustomFields: ['weight'],
        sort: [{ field: 'cf:weight', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(cfNumericSortRes.items.slice(0, 5).map((r) => r.cf_weight)).toEqual([5, 20, 42, 100, 300])

      const nonBaseDocFilterRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id'],
        filters: { extra_doc_tag: { $eq: 'featured' } },
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(nonBaseDocFilterRes.items.map((r) => r.id)).toEqual([id1])

      const orCfFilterRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        filters: {
          $or: [
            { sku: { $eq: 'SKU-01' } },
            { 'cf:color': { $eq: 'emerald' } },
          ],
        },
        sort: [{ field: 'id', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(orCfFilterRes.items.map((r) => r.id)).toEqual([id1, id3])

      // preparedCfSources fallback (LEFT and INNER profile joins)
      const cust1 = em.create(CustomerEntity, {
        id: randomUUID(), tenantId, organizationId: orgA, kind: 'person', displayName: 'Ada',
      })
      const cust2 = em.create(CustomerEntity, {
        id: randomUUID(), tenantId, organizationId: orgA, kind: 'person', displayName: 'Grace',
      })
      const prof1 = em.create(CustomerPersonProfile, { id: randomUUID(), tenantId, organizationId: orgA, entity: cust1 })
      em.create(CustomFieldDef, {
        entityId: PERSON_PROFILE, key: 'badge', kind: 'text', tenantId, organizationId: orgA, isActive: true,
      })
      em.create(EntityIndexRow, { entityType: CUSTOMER_ENTITY, entityId: cust1.id, tenantId, organizationId: orgA, doc: {} })
      em.create(EntityIndexRow, { entityType: CUSTOMER_ENTITY, entityId: cust2.id, tenantId, organizationId: orgA, doc: {} })
      em.create(EntityIndexRow, { entityType: PERSON_PROFILE, entityId: prof1.id, tenantId, organizationId: orgA, doc: { 'cf:badge': 'gold' } })
      await em.flush()

      const leftCfSourceRes = await engine.query<Record<string, unknown>>(CUSTOMER_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'display_name', 'cf:badge'],
        includeCustomFields: ['badge'],
        customFieldSources: [{
          entityId: PERSON_PROFILE,
          table: 'customer_people',
          alias: 'person_profile',
          join: { fromField: 'id', toField: 'entity_id', type: 'left' },
        }],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(leftCfSourceRes.items.map((r) => [r.display_name, r.cf_badge])).toEqual([
        ['Ada', 'gold'],
        ['Grace', null],
      ])

      const innerCfSourceRes = await engine.query<Record<string, unknown>>(CUSTOMER_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'display_name', 'cf:badge'],
        includeCustomFields: ['badge'],
        customFieldSources: [{
          entityId: PERSON_PROFILE,
          table: 'customer_people',
          alias: 'person_profile',
          join: { fromField: 'id', toField: 'entity_id', type: 'inner' },
        }],
        sort: [{ field: 'display_name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(innerCfSourceRes.items.map((r) => [r.display_name, r.cf_badge])).toEqual([
        ['Ada', 'gold'],
      ])

      // 5. preferredIdOrder (absent IDs sort NULLS LAST, tie-break by id) & preferredSearchOrder
      const prefIdRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        preferredIdOrder: [id5, id2],
        page: { page: 1, pageSize: 5 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(prefIdRes.items.map((r) => r.id)).toEqual([id5, id2, id1, id3, id4])
      expect(prefIdRes.items.map((r) => r.cf_color)).toEqual(['cobalt', 'amber', 'crimson', 'emerald', null])

      const prefSearchRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'title', 'cf:color'],
        includeCustomFields: ['color'],
        preferredSearchOrder: {
          columns: ['title', 'sku'],
          term: 'alpha',
          tiebreakColumn: 'sku',
        },
        page: { page: 1, pageSize: 4 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      // Exact title matches ('Alpha') rank first (ordered by tiebreakColumn sku), then remaining rows
      expect(prefSearchRes.items.slice(0, 2).map((r) => r.id)).toEqual([id1, id2])

      // 6. inlineListCount on non-empty page, last partial page, and empty out-of-range page
      const inlinePage1 = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'title', 'cf:color'],
        includeCustomFields: ['color'],
        inlineListCount: true,
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 3 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(inlinePage1.total).toBe(7)
      expect(inlinePage1.items).toHaveLength(3)
      expect(inlinePage1.items[0]).not.toHaveProperty('__om_list_count')

      const inlinePartialLast = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'title', 'cf:color'],
        includeCustomFields: ['color'],
        inlineListCount: true,
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 3, pageSize: 3 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(inlinePartialLast.total).toBe(7)
      expect(inlinePartialLast.items).toHaveLength(1)

      const inlineEmptyPage = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'title', 'cf:color'],
        includeCustomFields: ['color'],
        inlineListCount: true,
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 99, pageSize: 3 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(inlineEmptyPage.items).toEqual([])
      expect(inlineEmptyPage.total).toBe(7)

      // 7. Encrypted base fields + encrypted cf:* fields with narrow opts.fields (tenant_id injected then stripped)
      const decryptedNarrow = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['secret_note', 'cf:secret_cf'],
        includeCustomFields: ['secret_cf'],
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 2 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(decryptedNarrow.items).toEqual([
        { secret_note: 'top-secret-1', cf_secret_cf: 'cf-sec-1' },
        { secret_note: 'top-secret-2', cf_secret_cf: 'cf-sec-2' },
      ])
      for (const item of decryptedNarrow.items) {
        expect(item).not.toHaveProperty('tenant_id')
        expect(item).not.toHaveProperty('id')
        expect(item).not.toHaveProperty('organization_id')
      }

      // 8. Soft-deleted rows (withDeleted: false vs true, plus soft-deleted ei row on live base row)
      const liveOnly = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 20 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(liveOnly.items.find((r) => r.id === idSoftBase)).toBeUndefined()
      expect(liveOnly.items.find((r) => r.id === idSoftEi)?.cf_color).toBeNull()

      const withDeletedRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationId: orgA,
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        withDeleted: true,
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 20 },
        skipAutoReindex: true,
      })
      const refWithDeleted = await runLegacyReference({
        withDeleted: true,
        orderSql: 'b.sku asc, b.id asc',
        limit: 20,
        offset: 0,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(withDeletedRes.total).toBe(refWithDeleted.total)
      expect(withDeletedRes.items.map((r) => ({ id: r.id, cf_color: r.cf_color }))).toEqual(
        refWithDeleted.rows.map((r) => ({ id: r.id, cf_color: r.cf_color })),
      )
      expect(withDeletedRes.items.find((r) => r.id === idSoftBase)?.cf_color).toBe('slate')
      expect(withDeletedRes.items.find((r) => r.id === idSoftEi)?.cf_color).toBe('ghost')

      // 9. Multi-org scoping (organizationIds including null org) & cross-tenant isolation
      const multiOrgRes = await engine.query<Record<string, unknown>>(PRODUCT_ENTITY, {
        tenantId,
        organizationIds: [orgA, orgB, null],
        fields: ['id', 'cf:color'],
        includeCustomFields: ['color'],
        sort: [{ field: 'sku', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 20 },
        skipAutoReindex: true,
      })
      const refMultiOrg = await runLegacyReference({
        orgIds: [orgA, orgB, null],
        orderSql: 'b.sku asc, b.id asc',
        limit: 20,
        offset: 0,
      })
      expect(shapes.at(-1)).toBe('deferred')
      expect(multiOrgRes.total).toBe(refMultiOrg.total)
      expect(multiOrgRes.items.map((r) => ({ id: r.id, cf_color: r.cf_color }))).toEqual(
        refMultiOrg.rows.map((r) => ({ id: r.id, cf_color: r.cf_color })),
      )
      expect(multiOrgRes.items.find((r) => r.id === idOrgB)?.cf_color).toBe('violet')
      expect(multiOrgRes.items.find((r) => r.id === idNullOrg)?.cf_color).toBeNull()
      expect(multiOrgRes.items.find((r) => r.id === idOtherTenant)).toBeUndefined()

      expect(fallback.query).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })

  test('org-less table with multi-org entity_indexes rows: Path A deduplicates base rows, cf:* projection stays on legacy and never exceeds pageSize', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_LIST_COUNT_CAP: '0',
      FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES: 'true',
    })

    try {
      const em = orm.em.fork()
      const db = em.getKysely() as unknown as Kysely<any>

      const tenantId = randomUUID()
      const org1 = randomUUID()
      const org2 = randomUUID()

      em.create(CustomFieldDef, {
        entityId: ORGLESS_ENTITY,
        key: 'scope_note',
        kind: 'text',
        tenantId,
        organizationId: null,
        isActive: true,
      })
      await em.flush()

      const roleIds = Array.from({ length: 5 }, (_, idx) =>
        `20000000-0000-4000-8000-00000000000${idx + 1}`,
      )

      for (let i = 0; i < roleIds.length; i++) {
        const id = roleIds[i]
        await db.insertInto('deferred_orgless_roles').values({
          id,
          tenant_id: tenantId,
          deleted_at: null,
          name: `Role ${i + 1}`,
        }).execute()

        // Simulate org-scoped reindexing writing multiple entity_indexes rows per org-less record
        for (const orgId of [org1, org2, null]) {
          await sql`
            insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc, created_at, updated_at)
            values (${ORGLESS_ENTITY}, ${id}, ${orgId}, ${tenantId}, ${JSON.stringify({ 'cf:scope_note': `note-${i + 1}-${orgId ?? 'null'}` })}::jsonb, now(), now())
          `.execute(db)
        }
      }

      const fallback = {
        query: jest.fn(async () => {
          throw new Error('[internal] HybridQueryEngine must handle org-less fixture without fallback')
        }),
      }
      const engine = new HybridQueryEngine(em, fallback as unknown as BasicQueryEngine)
      const shapes = captureDataShapes(engine)

      // Path A (!hasCfSelect): omits LEFT JOIN entity_indexes -> exactly 5 deduplicated rows
      const prunedRes = await engine.query<{ id: string; name: string }>(ORGLESS_ENTITY, {
        tenantId,
        fields: ['id', 'name'],
        sort: [{ field: 'name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 10 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('pruned')
      expect(prunedRes.total).toBe(5)
      expect(prunedRes.items).toHaveLength(5)
      expect(prunedRes.items.map((r) => r.id)).toEqual(roleIds)

      // cf:* projection on org-less table stays on legacy (gated by hasOrganizationColumn) and never exceeds pageSize
      const legacyCfRes = await engine.query<{ id: string; name: string; cf_scope_note?: string }>(ORGLESS_ENTITY, {
        tenantId,
        fields: ['id', 'name', 'cf:scope_note'],
        includeCustomFields: ['scope_note'],
        sort: [{ field: 'name', dir: SortDir.Asc }],
        page: { page: 1, pageSize: 3 },
        skipAutoReindex: true,
      })
      expect(shapes.at(-1)).toBe('legacy')
      expect(legacyCfRes.items.length).toBeLessThanOrEqual(3)
      expect(fallback.query).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })

  test('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON): no entity_indexes beneath Limit, Temp Written Blocks === 0, and bounded sort methods on Path A & Path B1', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_LIST_COUNT_CAP: '0',
      FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES: 'true',
      OM_QUERY_INDEX_DEBUG: 'true',
      QUERY_ENGINE_DEBUG_SQL: 'true',
    })

    try {
      const em = orm.em.fork()
      const db = em.getKysely() as unknown as Kysely<any>

      const tenantId = randomUUID()
      const organizationId = randomUUID()

      em.create(CustomFieldDef, {
        entityId: EXPLAIN_ENTITY,
        key: 'color',
        kind: 'text',
        tenantId,
        organizationId,
        isActive: true,
      })
      await em.flush()

      // Seed 3,000 products with wide JSONB docs (~2.5KB each -> ~7.5MB total) so a pre-LIMIT join
      // under work_mem = 1MB would spill to disk if entity_indexes sat beneath Limit.
      await sql`
        insert into deferred_explain_products (id, tenant_id, organization_id, title, category, sku)
        select
          ('30000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
          ${tenantId}::uuid,
          ${organizationId}::uuid,
          'Product ' || lpad(((n * 7919) % 3000)::text, 5, '0') || '-' || n::text,
          'Cat-' || lpad(((n * 104729) % 3000)::text, 5, '0'),
          'SKU-' || lpad(n::text, 5, '0')
        from generate_series(1, 3000) as n
      `.execute(db)

      await sql`
        insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc, created_at, updated_at)
        select
          ${EXPLAIN_ENTITY},
          p.id::text,
          p.organization_id,
          p.tenant_id,
          jsonb_build_object(
            'cf:color', 'color-' || (row_number() over () % 10)::text,
            'padding', repeat('x', 2400)
          ),
          now(),
          now()
        from deferred_explain_products as p
        where p.tenant_id = ${tenantId}::uuid
      `.execute(db)

      await sql`analyze deferred_explain_products`.execute(db)
      await sql`analyze entity_indexes`.execute(db)

      const fallback = {
        query: jest.fn(async () => {
          throw new Error('[internal] HybridQueryEngine must handle explain fixture without fallback')
        }),
      }
      const engine = new HybridQueryEngine(em, fallback as unknown as BasicQueryEngine)

      const capturedSql: Array<{ sql: string; parameters: readonly unknown[]; dataShape: string }> = []
      const origDebug = (engine as any).debug.bind(engine)
      jest.spyOn(engine as any, 'debug').mockImplementation((...args: any[]) => {
        const [label, payload] = args
        if (label === 'query:sql:data' && payload?.sql) {
          capturedSql.push({
            sql: String(payload.sql),
            parameters: (payload.bindings ?? []) as readonly unknown[],
            dataShape: String(payload.dataShape),
          })
        }
        return origDebug(...args)
      })

      const runExplainAndAssert = async (
        label: string,
        opts: QueryOptions,
        expectedShape: 'pruned' | 'deferred',
      ) => {
        const beforeCount = capturedSql.length
        const res = await engine.query<Record<string, unknown>>(EXPLAIN_ENTITY, opts)
        expect(res.items).toHaveLength(20)
        expect(capturedSql.length).toBeGreaterThan(beforeCount)
        const stmt = capturedSql.at(-1)!
        expect(stmt.dataShape).toBe(expectedShape)

        const compiled: CompiledQuery = {
          sql: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${stmt.sql}`,
          parameters: stmt.parameters,
          query: {} as any,
        }

        const plan = await db.transaction().execute(async (trx) => {
          await sql`set local work_mem = '1MB'`.execute(trx)
          const explainRes = await trx.executeQuery<{ 'QUERY PLAN': Array<{ Plan: ExplainPlanNode }> }>(compiled)
          return explainRes.rows[0]['QUERY PLAN'][0].Plan
        })

        const allNodes = collectPlanNodes(plan)
        // 1. No entity_indexes scan/join node anywhere beneath the Limit node
        const limitNode = findFirstNodeByType(plan, 'Limit')
        expect(limitNode).not.toBeNull()
        const nodesUnderLimit = collectPlanNodes(limitNode!)
        const entityIndexUnderLimit = nodesUnderLimit.filter(
          (node) => node['Relation Name'] === 'entity_indexes',
        )
        expect({ label, entityIndexUnderLimit }).toEqual({ label, entityIndexUnderLimit: [] })

        // 2. Zero temp-file disk spills across every plan node; no external merge sort
        for (const node of allNodes) {
          expect(node['Temp Written Blocks'] ?? 0).toBe(0)
          if (node['Node Type'] === 'Sort') {
            expect(String(node['Sort Method'] ?? '')).not.toContain('external merge')
          }
        }

        // 3. Any Sort node beneath Limit uses top-N heapsort (when not elided by an ordered Index Scan)
        const innerSorts = nodesUnderLimit.filter((node) => node['Node Type'] === 'Sort')
        for (const sortNode of innerSorts) {
          expect(sortNode['Sort Method']).toBe('top-N heapsort')
        }

        // On Path B1 (deferred), any outer Sort above Limit (on b.__om_page_ord) runs in-memory on <= pageSize rows
        if (expectedShape === 'deferred') {
          const innerSortSet = new Set(innerSorts)
          const outerSorts = allNodes.filter((node) => node['Node Type'] === 'Sort' && !innerSortSet.has(node))
          for (const outerSort of outerSorts) {
            expect(outerSort['Actual Rows'] ?? 0).toBeLessThanOrEqual(20)
            expect(outerSort['Temp Written Blocks'] ?? 0).toBe(0)
            expect(['quicksort', 'top-N heapsort']).toContain(outerSort['Sort Method'])
          }
        }
      }

      // Indexed sort (eligible for composite Index Scan) — Path A and Path B1
      await runExplainAndAssert(
        'Path A indexed sort (ORDER BY title, id LIMIT 20)',
        {
          tenantId,
          organizationId,
          fields: ['id', 'title'],
          sort: [{ field: 'title', dir: SortDir.Asc }],
          page: { page: 1, pageSize: 20 },
          skipAutoReindex: true,
        },
        'pruned',
      )

      await runExplainAndAssert(
        'Path B1 indexed sort (ORDER BY title, id LIMIT 20 + cf:color)',
        {
          tenantId,
          organizationId,
          fields: ['id', 'title', 'cf:color'],
          includeCustomFields: ['color'],
          sort: [{ field: 'title', dir: SortDir.Asc }],
          page: { page: 1, pageSize: 20 },
          skipAutoReindex: true,
        },
        'deferred',
      )

      // Unindexed sort (forces inner Sort -> must be top-N heapsort, never external merge) — Path A and Path B1
      await runExplainAndAssert(
        'Path A unindexed sort (ORDER BY category, id LIMIT 20)',
        {
          tenantId,
          organizationId,
          fields: ['id', 'category'],
          sort: [{ field: 'category', dir: SortDir.Asc }],
          page: { page: 1, pageSize: 20 },
          skipAutoReindex: true,
        },
        'pruned',
      )

      await runExplainAndAssert(
        'Path B1 unindexed sort (ORDER BY category, id LIMIT 20 + cf:color)',
        {
          tenantId,
          organizationId,
          fields: ['id', 'category', 'cf:color'],
          includeCustomFields: ['color'],
          sort: [{ field: 'category', dir: SortDir.Asc }],
          page: { page: 1, pageSize: 20 },
          skipAutoReindex: true,
        },
        'deferred',
      )

      expect(fallback.query).not.toHaveBeenCalled()
    } finally {
      env.restore()
    }
  })
})
