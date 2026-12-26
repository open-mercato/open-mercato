import type { EntityManager } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { computeInputsChecksum, type PerfSeedDatabase, type PerfSeedDb } from '@open-mercato/shared/lib/perfSeed'
import { buildManifest } from '../catalog'
import { buildClaimBatch, idNamespace } from '../generator'
import { decryptUpstreamCustomerRows, loadLinkedUpstreamData } from '../links'
import { parseSeedPerfOptions } from '../options'
import { PERF_V1_PROFILE } from '../profile'
import { buildPlaceholderRefs } from '../setup'
import { emptyManifestCounts, type GeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const TEST_DEK = generateDek()
const FAKE_CIPHERTEXT_NAME = encryptWithAesGcm('Decrypted Industrial Corp', TEST_DEK).raw
const FAKE_CIPHERTEXT_EMAIL = encryptWithAesGcm('buyer@decrypted-industrial.test', TEST_DEK).raw

function createMockDb(tables: Record<string, Array<Record<string, unknown>>>): {
  db: PerfSeedDb
  queries: string[]
} {
  const queries: string[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      const sqlText = compiledQuery.sql
      queries.push(sqlText)
      if (sqlText.includes('information_schema.columns')) {
        return {
          rows: [
            { table_name: 'sales_orders', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
            { table_name: 'customer_entities', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
            { table_name: 'sales_order_lines', column_name: 'deleted_at', data_type: 'timestamp with time zone' },
          ],
        } as unknown as QueryResult<R>
      }
      if (sqlText.includes('from "sales_orders"')) {
        return { rows: tables.sales_orders ?? [] } as unknown as QueryResult<R>
      }
      if (sqlText.includes('from "customer_entities"')) {
        return { rows: tables.customer_entities ?? [] } as unknown as QueryResult<R>
      }
      if (sqlText.includes('from "sales_order_lines"')) {
        return { rows: tables.sales_order_lines ?? [] } as unknown as QueryResult<R>
      }
      return { rows: [] } as unknown as QueryResult<R>
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      return
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('warranty_claims perfSeed options and --link-existing', () => {
  const originalEnv = process.env.TENANT_DATA_ENCRYPTION

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.TENANT_DATA_ENCRYPTION
    } else {
      process.env.TENANT_DATA_ENCRYPTION = originalEnv
    }
  })

  it('parses CLI options and rejects upstream catalog flags without --link-existing', () => {
    const missingLink = parseSeedPerfOptions([
      '--tenant', SCOPE.tenantId,
      '--org', SCOPE.organizationId,
      '--tier', 'XS',
      '--sales-catalog', 'sales-catalog.json',
    ])
    expect(missingLink.ok).toBe(false)
    if (!missingLink.ok) {
      expect(missingLink.message).toContain('--link-existing')
    }

    const valid = parseSeedPerfOptions(
      [
        '--tenant', SCOPE.tenantId,
        '--org', SCOPE.organizationId,
        '--tier', 'XS',
        '--scale', '0.1',
        '--link-existing',
        '--sales-catalog', 'sales/catalog.json',
        '--customers-catalog', 'customers/catalog.json',
      ],
      new Date('2026-11-26T00:00:00.000Z'),
      '/tmp/test-cwd',
    )
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.options.linkExisting).toBe(true)
      expect(valid.options.salesCatalog).toBe(path.resolve('/tmp/test-cwd', 'sales/catalog.json'))
      expect(valid.options.customersCatalog).toBe(path.resolve('/tmp/test-cwd', 'customers/catalog.json'))
    }
  })

  it('decrypts encrypted upstream customer PII before snapshotting and fails closed if decryption leaves ciphertext', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const customerId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
    const rawRows = [
      {
        id: customerId,
        display_name: FAKE_CIPHERTEXT_NAME,
        primary_email: FAKE_CIPHERTEXT_EMAIL,
      },
    ]

    const decryptService = {
      decryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
        ...payload,
        display_name: 'Decrypted Industrial Corp',
        primary_email: 'buyer@decrypted-industrial.test',
      })),
    } as unknown as TenantDataEncryptionService

    const decrypted = await decryptUpstreamCustomerRows({
      rows: rawRows,
      scope: SCOPE,
      encryptionService: decryptService,
    })
    expect(decrypted).toEqual([
      {
        id: customerId,
        displayName: 'Decrypted Industrial Corp',
        primaryEmail: 'buyer@decrypted-industrial.test',
      },
    ])

    // Missing service fails closed
    await expect(
      decryptUpstreamCustomerRows({ rows: rawRows, scope: SCOPE, encryptionService: null }),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/i)

    // Unopened ciphertext fails closed (prevents snapshotting ciphertext or double-encrypting)
    const brokenService = {
      decryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({ ...payload })),
    } as unknown as TenantDataEncryptionService
    await expect(
      decryptUpstreamCustomerRows({ rows: rawRows, scope: SCOPE, encryptionService: brokenService }),
    ).rejects.toThrow(/refusing to snapshot ciphertext/i)
  })

  it('loads real scoped sales_orders and decrypted customer_entities, detects checksum drift, and summarizes pools in manifest', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'wc-perf-links-'))
    const orderId1 = '10000000-0000-4000-8000-000000000001'
    const orderId2 = '10000000-0000-4000-8000-000000000002'
    const customerId1 = '20000000-0000-4000-8000-000000000001'
    const orderLineId1 = '30000000-0000-4000-8000-000000000001'
    const productId1 = '40000000-0000-4000-8000-000000000001'

    try {
      const salesCatalogPath = path.join(tmpDir, 'sales-catalog.json')
      const customersCatalogPath = path.join(tmpDir, 'customers-catalog.json')
      await writeFile(
        salesCatalogPath,
        JSON.stringify({
          suite: 'sales',
          tenantId: SCOPE.tenantId,
          organizationId: SCOPE.organizationId,
          orders: { light: [orderId1] },
        }),
      )
      await writeFile(
        customersCatalogPath,
        JSON.stringify({
          suite: 'customers',
          tenantId: SCOPE.tenantId,
          organizationId: SCOPE.organizationId,
          companies: { light: [customerId1] },
        }),
      )

      const decryptService = {
        decryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
          ...payload,
          display_name: 'Linked Plaintext Account',
          primary_email: 'claims@linked-plaintext.test',
        })),
      } as unknown as TenantDataEncryptionService

      const { db: db1, queries: queries1 } = createMockDb({
        sales_orders: [
          {
            id: orderId1,
            order_number: 'SO-LINKED-001',
            customer_entity_id: customerId1,
            currency_code: 'EUR',
            placed_at: new Date('2026-06-15T10:00:00.000Z'),
            created_at: new Date('2026-06-15T10:00:00.000Z'),
          },
        ],
        customer_entities: [
          {
            id: customerId1,
            display_name: FAKE_CIPHERTEXT_NAME,
            primary_email: FAKE_CIPHERTEXT_EMAIL,
          },
        ],
        sales_order_lines: [
          {
            id: orderLineId1,
            order_id: orderId1,
            product_id: productId1,
            product_variant_id: null,
            name: 'Linked Industrial Drive',
            catalog_snapshot: { sku: 'LINKED-SKU-01' },
            unit_price_gross: '199.50',
            quantity: '2',
          },
        ],
      })

      const linked1 = await loadLinkedUpstreamData({
        db: db1,
        em: {} as EntityManager,
        scope: SCOPE,
        encryptionService: decryptService,
        salesCatalogPath,
        customersCatalogPath,
      })

      expect(linked1.mode).toBe('linked')
      expect(linked1.orders).toHaveLength(1)
      expect(linked1.customers).toHaveLength(1)
      expect(linked1.customers[0].displayName).toBe('Linked Plaintext Account')
      expect(linked1.customers[0].primaryEmail).toBe('claims@linked-plaintext.test')
      expect(queries1.some((q) => q.includes('order by "id" asc') && q.includes('deleted_at is null'))).toBe(true)

      // Generated claims carry linked IDs and clean decrypted plaintext customer PII
      const ns = idNamespace({ profile: PERF_V1_PROFILE, seed: 42, scope: SCOPE })
      const refs1 = buildPlaceholderRefs(ns, [], linked1)
      const ctx: GeneratorContext = {
        profile: PERF_V1_PROFILE,
        tier: 'XS',
        seed: 42,
        anchor: new Date('2026-11-26T00:00:00.000Z'),
        scale: 0.01,
        scope: SCOPE,
        primaryClaimCount: 4,
        registrationCount: 3,
        refs: refs1,
        linked: linked1,
      }
      const claimBatch = buildClaimBatch(ctx, 0, 2)
      expect(claimBatch.rows.warranty_claims[0].order_id).toBe(orderId1)
      expect(claimBatch.rows.warranty_claims[0].order_number).toBe('SO-LINKED-001')
      expect(claimBatch.rows.warranty_claims[0].customer_id).toBe(customerId1)
      expect(claimBatch.rows.warranty_claims[0].customer_name).toBe('Linked Plaintext Account')
      expect(claimBatch.rows.warranty_claims[0].contact_email).toBe('claims@linked-plaintext.test')
      expect(claimBatch.rows.warranty_claim_lines[0].order_line_id).toBe(orderLineId1)
      expect(claimBatch.rows.warranty_claim_lines[0].sku).toBe('LINKED-SKU-01')

      // Manifest records summarizeLinkedPools
      const manifest = buildManifest(ctx, emptyManifestCounts(), {
        startedAt: '2026-11-26T00:00:00.000Z',
        finishedAt: new Date('2026-11-26T00:00:05.000Z'),
      })
      expect(manifest.linkedReferences).toBeDefined()
      expect(manifest.linkedReferences?.sales_orders?.count).toBe(1)
      expect(manifest.linkedReferences?.customer_entities?.count).toBe(1)

      // Checksum drifts if upstream rows change
      const { db: db2 } = createMockDb({
        sales_orders: [
          {
            id: orderId1,
            order_number: 'SO-LINKED-001',
            customer_entity_id: customerId1,
            currency_code: 'EUR',
            placed_at: new Date('2026-06-15T10:00:00.000Z'),
            created_at: new Date('2026-06-15T10:00:00.000Z'),
          },
          {
            id: orderId2,
            order_number: 'SO-LINKED-002',
            customer_entity_id: customerId1,
            currency_code: 'USD',
            placed_at: new Date('2026-06-16T10:00:00.000Z'),
            created_at: new Date('2026-06-16T10:00:00.000Z'),
          },
        ],
        customer_entities: [
          {
            id: customerId1,
            display_name: FAKE_CIPHERTEXT_NAME,
            primary_email: FAKE_CIPHERTEXT_EMAIL,
          },
        ],
        sales_order_lines: [],
      })
      const linked2 = await loadLinkedUpstreamData({
        db: db2,
        em: {} as EntityManager,
        scope: SCOPE,
        encryptionService: decryptService,
      })
      const refs2 = buildPlaceholderRefs(ns, [], linked2)
      const checksum1 = computeInputsChecksum({
        refs: refs1,
        encryptionEnabled: true,
        extra: { linkedMode: linked1.mode, linkedFingerprint: linked1.fingerprint },
      })
      const checksum2 = computeInputsChecksum({
        refs: refs2,
        encryptionEnabled: true,
        extra: { linkedMode: linked2.mode, linkedFingerprint: linked2.fingerprint },
      })
      expect(checksum1).not.toBe(checksum2)

      // Fails closed when upstream sales_orders are missing
      const { db: emptyDb } = createMockDb({ sales_orders: [], customer_entities: [] })
      await expect(
        loadLinkedUpstreamData({
          db: emptyDb,
          em: {} as EntityManager,
          scope: SCOPE,
          encryptionService: decryptService,
        }),
      ).rejects.toThrow(/expected at least 1 existing rows in sales_orders/i)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})
