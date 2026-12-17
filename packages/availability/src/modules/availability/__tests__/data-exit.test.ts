import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import availabilityDataExit from '../data-exit'
import availabilityPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const POLICY_ID = '33333333-3333-4333-8333-333333333333'
const STORE_ID = '44444444-4444-4444-8444-444444444444'
const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadAvailabilityOrmAndSnapshot() {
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
      entityId: `availability:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function findMissingOwnedEntitySources(
  entities: ReadonlyArray<{ entityId: string }>,
  declaration: {
    exclude?: Record<string, { reason: string }>
    gdprReturn?: { entities?: Record<string, unknown> }
  },
): string[] {
  const declared = new Set(Object.keys(declaration.gdprReturn?.entities ?? {}))
  const excluded = new Set(Object.keys(declaration.exclude ?? {}))
  return entities
    .map((entry) => entry.entityId)
    .filter((entityId) => !declared.has(entityId) && !excluded.has(entityId))
}

describe('availability data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy intact', () => {
    const validated = validateDataExitDeclaration('availability', availabilityDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'availability', declaration: availabilityDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('availability')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(availabilityPrivacy.dataClasses).toEqual([])
    expect(Object.keys(availabilityPrivacy.exemptTables ?? {}).sort()).toEqual([
      'availability_policies',
      'availability_reservations',
    ])
  })

  it('covers 100% of availability ORM entities and snapshot tables with strict tenant+org scoping and safe columns', () => {
    const { entities, snapshotTables } = loadAvailabilityOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    expect(findMissingOwnedEntitySources(entities, availabilityDataExit)).toEqual([])
    expect(findMissingOwnedEntitySources(entities, { gdprReturn: { entities: {} } }).sort()).toEqual([
      'availability:availability_policy',
      'availability:availability_reservation',
    ])

    expect(() =>
      validateDataExitDeclaration('availability', {
        gdprReturn: { entities: { 'catalog:catalog_product': { allowFields: ['id'] } } },
      }),
    ).toThrow(/owned by another module/)
    expect(() =>
      validateDataExitDeclaration('availability', {
        gdprReturn: {
          externalObjects: [
            { id: 'attachments.files', kind: 'attachment', enumerate: async () => [] },
          ],
        },
      }),
    ).toThrow(/must be prefixed with its module id/)

    const declaredEntities = availabilityDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'availability:availability_policy',
      'availability:availability_reservation',
    ])

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).not.toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.organization_id.nullable).not.toBe(true)

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      expect(policy.allowNestedPaths).toBeUndefined()
      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }
    }

    const policyEntry = entities.find((e) => e.entityId === 'availability:availability_policy')!
    expect(declaredEntities['availability:availability_policy'].allowFields.length).toBe(18)
    expect(Object.keys(policyEntry.table.columns).length).toBe(19)

    const reservationEntry = entities.find((e) => e.entityId === 'availability:availability_reservation')!
    expect(declaredEntities['availability:availability_reservation'].allowFields.length).toBe(10)
    expect(Object.keys(reservationEntry.table.columns).length).toBe(16)
  })

  it('projects availability_policy rows (both specific and inheriting defaults) while omitting tenant_id and undeclared extras', () => {
    const policy = availabilityDataExit.gdprReturn!.entities!['availability:availability_policy']
    const specificResult = projectGdprReturnRecord(
      {
        id: POLICY_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        store_id: STORE_ID,
        product_id: PRODUCT_ID,
        variant_id: VARIANT_ID,
        is_stock_managed: true,
        allow_backorder: true,
        backorder_lead_time_days: 7,
        preorder_release_at: '2027-01-15T00:00:00.000Z',
        low_stock_threshold: 5,
        min_order_quantity: 2,
        max_order_quantity: 100,
        quantity_increment: 2,
        hide_when_out_of_stock: false,
        is_active: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_opaque: { token: 'OMIT_OPAQUE' },
      },
      policy,
    )

    expect(specificResult.projected).toEqual({
      id: POLICY_ID,
      organization_id: ORG_ID,
      store_id: STORE_ID,
      product_id: PRODUCT_ID,
      variant_id: VARIANT_ID,
      is_stock_managed: true,
      allow_backorder: true,
      backorder_lead_time_days: 7,
      preorder_release_at: '2027-01-15T00:00:00.000Z',
      low_stock_threshold: 5,
      min_order_quantity: 2,
      max_order_quantity: 100,
      quantity_increment: 2,
      hide_when_out_of_stock: false,
      is_active: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(specificResult.omittedFields).toEqual(['extra_opaque', 'tenant_id'])
    expect(specificResult.omittedNestedPaths).toEqual([])
    expect(JSON.stringify(specificResult.projected)).not.toContain('OMIT_OPAQUE')

    const orgDefaultResult = projectGdprReturnRecord(
      {
        id: POLICY_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        store_id: null,
        product_id: null,
        variant_id: null,
        is_stock_managed: null,
        allow_backorder: false,
        backorder_lead_time_days: null,
        preorder_release_at: null,
        low_stock_threshold: null,
        min_order_quantity: null,
        max_order_quantity: null,
        quantity_increment: null,
        hide_when_out_of_stock: true,
        is_active: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      policy,
    )
    expect(orgDefaultResult.projected.store_id).toBeNull()
    expect(orgDefaultResult.projected.is_stock_managed).toBeNull()
    expect(orgDefaultResult.omittedFields).toEqual(['tenant_id'])
  })
})
