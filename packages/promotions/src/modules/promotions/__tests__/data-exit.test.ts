import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import promotionsDataExit from '../data-exit'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/i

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

function loadPromotionsOrmAndSnapshot() {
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
      entityId: `promotions:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('promotions data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('promotions', promotionsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'promotions', declaration: promotionsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('promotions')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
  })

  it('covers 100% of promotions ORM entities and snapshot tables with scoped parent-child paths, column parity, and safe policies', () => {
    const { entities, snapshotTables } = loadPromotionsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(9)

    const declaredEntities = promotionsDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = promotionsDataExit.exclude ?? {}
    const expectedIds = entities.map((entry) => entry.entityId).sort()
    const coveredIds = Array.from(new Set([...Object.keys(declaredEntities), ...Object.keys(excludedEntities)])).sort()
    expect(coveredIds).toEqual(expectedIds)

    const knownTables = new Set(snapshotTables.map((table) => table.name))
    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every promotions table has direct tenant_id + organization_id scoping columns,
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
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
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
    }
  })

  it('projects safe leaves for promotions, rules, benefits, and usages while omitting opaque payloads and tenant_id', () => {
    const promotionProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'Winter Sale',
        description: '20% off winter gear',
        order: 10,
        active: true,
        cumulative: false,
        tags: ['winter', 'vip'],
        excluded_tags: ['clearance'],
        eligible_currencies: ['EUR', 'USD'],
        exclude_flags: {
          exclude_promotional_prices: true,
          excludePromotionalPrices: true,
          unreviewedInternalFlag: 'OMIT_FLAG',
        },
        max_budget: '5000.00',
        budget_currency: 'EUR',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      promotionsDataExit.gdprReturn!.entities!['promotions:promotion'],
    )
    expect(promotionProjected.projected).toMatchObject({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      organization_id: ORG_ID,
      name: 'Winter Sale',
      tags: ['winter', 'vip'],
      excluded_tags: ['clearance'],
      eligible_currencies: ['EUR', 'USD'],
      exclude_flags: {
        exclude_promotional_prices: true,
        excludePromotionalPrices: true,
      },
    })
    expect(promotionProjected.omittedFields).toEqual(['tenant_id'])
    expect(promotionProjected.omittedNestedPaths).toEqual(['exclude_flags.unreviewedInternalFlag'])

    const ruleProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        rule_group_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3',
        promotion_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        rule_type: 'order_value',
        config: {
          value: '100.00',
          operator: 'gte',
          taxInclusive: true,
          limitToCategory: 'cat-winter',
          opaqueExtensionSecret: 'OMIT_RULE_SECRET',
        },
        sort_order: 0,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      promotionsDataExit.gdprReturn!.entities!['promotions:rule'],
    )
    expect(ruleProjected.projected).toMatchObject({
      rule_type: 'order_value',
      config: {
        value: '100.00',
        operator: 'gte',
        taxInclusive: true,
        limitToCategory: 'cat-winter',
      },
    })
    expect(ruleProjected.omittedFields).toEqual(['tenant_id'])
    expect(ruleProjected.omittedNestedPaths).toEqual(['config.opaqueExtensionSecret'])

    const benefitProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        rule_group_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3',
        promotion_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        benefit_type: 'product_discount',
        applies_to: 'unit',
        config: {
          discountType: 'percentage',
          value: '20',
          maxDiscount: '50.00',
          maxQuantity: 3,
          selector: 'cheapest',
          labels: { en: '20% off' },
          tiers: [{ threshold: '100', discountType: 'percentage', value: '10' }],
          privateExtensionToken: 'OMIT_BENEFIT_SECRET',
        },
        sort_order: 0,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      promotionsDataExit.gdprReturn!.entities!['promotions:benefit'],
    )
    expect(benefitProjected.projected).toMatchObject({
      benefit_type: 'product_discount',
      applies_to: 'unit',
      config: {
        discountType: 'percentage',
        value: '20',
        maxDiscount: '50.00',
        maxQuantity: 3,
        selector: 'cheapest',
      },
    })
    expect(benefitProjected.omittedFields).toEqual(['tenant_id'])
    expect(benefitProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining(['config.labels.en', 'config.tiers', 'config.privateExtensionToken']),
    )

    const usageProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        promotion_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        order_id: 'ord-123',
        order_type: 'order',
        customer_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        currency: 'EUR',
        total_discount_amount: '20.00',
        effects_snapshot: [{ type: 'CART_DISCOUNT', amountNet: '-20.00', metadata: { secret: 'OMIT_EFFECTS_SNAPSHOT' } }],
        registered_at: '2026-12-01T10:00:00.000Z',
        reverted_at: null,
      },
      promotionsDataExit.gdprReturn!.entities!['promotions:promotion_usage'],
    )
    expect(usageProjected.projected).toMatchObject({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
      organization_id: ORG_ID,
      promotion_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      order_id: 'ord-123',
      order_type: 'order',
      customer_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
      currency: 'EUR',
      total_discount_amount: '20.00',
    })
    expect(usageProjected.omittedFields).toEqual(['effects_snapshot', 'tenant_id'])
    expect(JSON.stringify(usageProjected.projected)).not.toContain('OMIT_EFFECTS_SNAPSHOT')

    const reservationProjected = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee6',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        code_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7',
        code_string: 'WINTER20',
        cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        customer_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        created_at: '2026-12-01T10:00:00.000Z',
        expires_at: '2026-12-01T11:00:00.000Z',
      },
      promotionsDataExit.gdprReturn!.entities!['promotions:code_reservation'],
    )
    expect(reservationProjected.projected).toEqual({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee6',
      organization_id: ORG_ID,
      code_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee7',
      code_string: 'WINTER20',
      cart_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      customer_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
      created_at: '2026-12-01T10:00:00.000Z',
      expires_at: '2026-12-01T11:00:00.000Z',
    })
    expect(reservationProjected.omittedFields).toEqual(['tenant_id'])
  })
})
