import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import cartDataExit from '../data-exit'
import cartEncryptionMaps from '../encryption'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/i

const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set([
  'customer_ids',
  'customer_group_ids',
])

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
  foreignKeys?: Record<string, { columnNames: string[]; referencedTableName: string; referencedColumnNames: string[] }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadCartOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `cart:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return cartEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms })
}

describe('cart data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('cart', cartDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'cart', declaration: cartDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('cart')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'cart:cart': ['token_hash'],
    })
  })

  it('covers 100% of cart ORM entities and snapshot tables with scoped parent-child paths, column parity, and safe policies', () => {
    const { entities, snapshotTables } = loadCartOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(5)

    const declaredEntities = cartDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = cartDataExit.exclude ?? {}
    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = Array.from(new Set([...Object.keys(declaredEntities), ...Object.keys(excludedEntities)])).sort()
    expect(coveredIds).toEqual(expectedIds)

    const knownTables = new Set(snapshotTables.map((table) => table.name))
    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every cart table has direct tenant_id + organization_id scoping columns,
      // and all intra-module foreign keys point to valid module tables.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      for (const fk of Object.values(entry.table.foreignKeys ?? {})) {
        const refTable = fk.referencedTableName.split('.').pop() ?? fk.referencedTableName
        expect(knownTables.has(refTable)).toBe(true)
      }

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('buyer_digest')
        expect(field).not.toBe('checkout_session_id')
        expect(field).not.toBe('request_digest')
        expect(field).not.toBe('key')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }

      for (const denied of cartDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }
    }
  })

  it('projects decrypted cart fields and safe totals leaves while omitting token_hash, digests, checkout_session_id, and opaque payloads', async () => {
    const encryption = createEncryptionService()
    const cartRow = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      token_hash: 'SHA256_GUEST_CART_BEARER_TOKEN_HASH',
      channel: 'storefront',
      kind: 'basket',
      status: 'active',
      currency_code: 'EUR',
      locale: 'en-US',
      customer_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      customer_ids: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      customer_group_ids: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'],
      tax_mode: 'gross',
      email: 'buyer@example.com',
      note: 'Please gift wrap',
      buyer_digest: 'INTERNAL_BUYER_DIGEST',
      assortment_scope_hash: 'INTERNAL_ASSORTMENT_HASH',
      checkout_session_id: 'LIVE_CHECKOUT_LOCK_SESSION_ID',
      totals: {
        subtotalNetAmount: 100,
        subtotalGrossAmount: 123,
        discountTotalAmount: 10,
        taxTotalAmount: 23,
        grandTotalNetAmount: 90,
        grandTotalGrossAmount: 113,
        grandTotalGrossAmountExact: '113.00',
        internalCostMargin: 44,
      },
      totals_computed_at: '2026-12-01T10:00:00.000Z',
      promotion_effects: [{ promotionId: 'p-1', effects: [{ secret: 'OMIT_PROMO_EFFECTS' }] }],
      requires_approval: false,
      metadata: { sessionIpFingerprint: 'OMIT_CART_METADATA' },
      last_activity_at: '2026-12-01T10:05:00.000Z',
      expires_at: '2026-12-15T10:05:00.000Z',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:05:00.000Z',
    }

    const encrypted = await encryption.encryptEntityPayload('cart:cart', cartRow, TENANT_ID, ORG_ID)
    expect(isEncryptedPayloadShape(encrypted.email)).toBe(true)
    expect(isEncryptedPayloadShape(encrypted.note)).toBe(true)

    const decrypted = await encryption.decryptEntityPayload('cart:cart', encrypted, TENANT_ID, ORG_ID)
    const result = projectGdprReturnRecord(decrypted, cartDataExit.gdprReturn!.entities!['cart:cart'])

    expect(result.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      channel: 'storefront',
      kind: 'basket',
      status: 'active',
      currency_code: 'EUR',
      customer_ids: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      customer_group_ids: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'],
      email: 'buyer@example.com',
      note: 'Please gift wrap',
      totals: {
        subtotalNetAmount: 100,
        subtotalGrossAmount: 123,
        discountTotalAmount: 10,
        taxTotalAmount: 23,
        grandTotalNetAmount: 90,
        grandTotalGrossAmount: 113,
        grandTotalGrossAmountExact: '113.00',
      },
    })
    expect(result.omittedFields).toEqual(
      expect.arrayContaining([
        'assortment_scope_hash',
        'buyer_digest',
        'checkout_session_id',
        'metadata',
        'promotion_effects',
        'tenant_id',
        'token_hash',
      ]),
    )
    expect(result.omittedNestedPaths).toEqual(['totals.internalCostMargin'])

    const serialized = JSON.stringify(result.projected)
    for (const secret of [
      'SHA256_GUEST_CART_BEARER_TOKEN_HASH',
      'INTERNAL_BUYER_DIGEST',
      'INTERNAL_ASSORTMENT_HASH',
      'LIVE_CHECKOUT_LOCK_SESSION_ID',
      'OMIT_PROMO_EFFECTS',
      'OMIT_CART_METADATA',
      TENANT_ID,
    ]) {
      expect(serialized).not.toContain(secret)
    }
  })

  it('projects safe leaves for cart_line and cart_promotion_application and omits opaque replay/snapshot payloads on child tables', () => {
    const lineProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        line_number: 1,
        product_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        name: 'Standing Desk',
        quantity: '2.0000',
        option_values: { color: 'oak', privateTag: 'OMIT_OPTIONS' },
        uom_snapshot: {
          version: 1,
          productId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          baseUnitCode: 'pc',
          enteredUnitCode: 'pc',
          enteredQuantity: '2',
          rounding: { mode: 'half_up', scale: 4 },
          opaqueDebug: 'OMIT_UOM_DEBUG',
        },
        line_totals: {
          netAmount: 100,
          netAmountExact: '100.00',
          grossAmount: 123,
          grossAmountExact: '123.00',
          taxAmount: 23,
          taxAmountExact: '23.00',
          discountAmount: 0,
          discountAmountExact: '0.00',
          amountDecimalPlaces: 2,
          line: { configuration: { internalSecret: 'OMIT_LINE_CONFIG' } },
          adjustments: [{ code: 'PROMO', metadata: { secret: 'OMIT_ADJ' } }],
        },
        configuration: { customEngraving: 'OMIT_CONFIG' },
        configuration_hash: 'MD5_CONFIG_HASH',
        metadata: { traceId: 'OMIT_LINE_META' },
        origin: 'customer',
        added_by_actor_type: 'buyer',
        priced_at: '2026-12-01T10:00:00.000Z',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      },
      cartDataExit.gdprReturn!.entities!['cart:cart_line'],
    )
    expect(lineProjected.projected).toMatchObject({
      name: 'Standing Desk',
      quantity: '2.0000',
      uom_snapshot: {
        version: 1,
        baseUnitCode: 'pc',
        rounding: { mode: 'half_up', scale: 4 },
      },
      line_totals: {
        netAmount: 100,
        netAmountExact: '100.00',
        grossAmount: 123,
        grossAmountExact: '123.00',
        amountDecimalPlaces: 2,
      },
    })
    expect(lineProjected.omittedFields).toEqual(
      expect.arrayContaining(['configuration', 'configuration_hash', 'metadata', 'option_values', 'tenant_id']),
    )
    expect(lineProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining([
        'uom_snapshot.opaqueDebug',
        'line_totals.line.configuration.internalSecret',
        'line_totals.adjustments',
      ]),
    )

    const promoAppProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        promotion_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        code: 'SUMMER10',
        scope: 'line',
        effect: {
          type: 'LINE_DISCOUNT',
          appliesTo: 'line',
          currency: 'EUR',
          targetLineId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
          amountNet: '-10.00',
          amountGross: '-12.30',
          basis: 'net',
          label: { en: 'Summer 10%' },
          opaqueProviderPayload: 'OMIT_EFFECT_EXTRA',
        },
        amount_net: '-10.00',
        amount_gross: '-12.30',
        applied_at: '2026-12-01T10:00:00.000Z',
      },
      cartDataExit.gdprReturn!.entities!['cart:cart_promotion_application'],
    )
    expect(promoAppProjected.projected).toMatchObject({
      code: 'SUMMER10',
      effect: {
        type: 'LINE_DISCOUNT',
        appliesTo: 'line',
        currency: 'EUR',
        targetLineId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        amountNet: '-10.00',
        amountGross: '-12.30',
        basis: 'net',
      },
    })
    expect(promoAppProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining(['effect.label.en', 'effect.opaqueProviderPayload']),
    )

    const idempotencyProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        key: 'CLIENT_IDEMPOTENCY_KEY',
        request_digest: 'SHA256_REQUEST_DIGEST',
        response_status: 201,
        response_body: { lineId: 'l-1', opaquePayload: 'OMIT_REPLAY_BODY' },
        created_at: '2026-12-01T10:00:00.000Z',
      },
      cartDataExit.gdprReturn!.entities!['cart:cart_idempotency_key'],
    )
    expect(idempotencyProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      organization_id: ORG_ID,
      cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      response_status: 201,
      created_at: '2026-12-01T10:00:00.000Z',
    })
    expect(idempotencyProjected.omittedFields).toEqual(
      expect.arrayContaining(['key', 'request_digest', 'response_body', 'tenant_id']),
    )

    const mergeLogProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        source_cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
        target_cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        strategy: 'sum',
        source_snapshot: [{ lineId: 'old-1', configuration: { secret: 'OMIT_SNAPSHOT' } }],
        outcome: [{ sourceLineId: 'old-1', targetLineId: 'new-1', disposition: 'summed' }],
        merged_by_actor_type: 'buyer',
        merged_by_actor_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        created_at: '2026-12-01T10:00:00.000Z',
      },
      cartDataExit.gdprReturn!.entities!['cart:cart_merge_log'],
    )
    expect(mergeLogProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5',
      organization_id: ORG_ID,
      source_cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9',
      target_cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      strategy: 'sum',
      merged_by_actor_type: 'buyer',
      merged_by_actor_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
      created_at: '2026-12-01T10:00:00.000Z',
    })
    expect(mergeLogProjected.omittedFields).toEqual(['outcome', 'source_snapshot', 'tenant_id'])
  })
})
