import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import perspectivesDataExit from '../data-exit'
import perspectivesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const ROLE_ID = '44444444-4444-4444-8444-444444444444'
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

function loadPerspectivesOrmAndSnapshot() {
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
      entityId: `perspectives:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('perspectives data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy registration intact', () => {
    const validated = validateDataExitDeclaration('perspectives', perspectivesDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'perspectives', declaration: perspectivesDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('perspectives')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(perspectivesPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'perspectives.user_perspectives',
        tables: ['perspectives'],
        handler: 'perspectivesPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
    expect(perspectivesPrivacy.exemptTables).toEqual({
      role_perspectives: expect.objectContaining({ reason: expect.any(String) }),
    })
  })

  it('covers 100% of perspectives ORM entities and snapshot tables with safe scoping and allowNestedPaths-only JSONB', () => {
    const { entities, snapshotTables } = loadPerspectivesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = perspectivesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'perspectives:perspective',
      'perspectives:role_perspective',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Both tables carry nullable tenant_id and organization_id; platform-global rows
      // (tenant_id IS NULL) are never selected, and org-scoped runs stay isolated.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).toBe(true)
      expect(entry.table.columns.organization_id.nullable).toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('settings_json')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      expect(policy.allowNestedPaths).toEqual({
        settings_json: ['columnOrder', 'pageSize', 'searchValue'],
      })
    }
  })

  it('projects safe settings_json leaf paths and omits dynamic maps, opaque filters, and sorting object arrays', () => {
    const userPerspectiveProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        user_id: USER_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        table_id: 'customers.people',
        name: 'Active Enterprise Contacts',
        settings_json: {
          columnOrder: ['displayName', 'primaryEmail', 'createdAt'],
          pageSize: 50,
          searchValue: 'Acme',
          columnVisibility: { primaryEmail: true, internalRisk: false },
          columnSizing: { displayName: 240, primaryEmail: 300 },
          filters: { status: 'active', secretToken: 'OMIT_FILTER_SECRET' },
          sorting: [{ id: 'createdAt', desc: true }],
          arbitraryExtra: 'OMIT_SETTINGS_EXTRA',
        },
        is_default: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_column: 'OMIT_EXTRA_COL',
      },
      perspectivesDataExit.gdprReturn!.entities!['perspectives:perspective'],
    )

    expect(userPerspectiveProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      user_id: USER_ID,
      organization_id: ORG_ID,
      table_id: 'customers.people',
      name: 'Active Enterprise Contacts',
      settings_json: {
        columnOrder: ['displayName', 'primaryEmail', 'createdAt'],
        pageSize: 50,
        searchValue: 'Acme',
      },
      is_default: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(userPerspectiveProjection.omittedFields).toEqual(['extra_column', 'tenant_id'])
    expect(userPerspectiveProjection.omittedNestedPaths).toEqual([
      'settings_json.arbitraryExtra',
      'settings_json.columnSizing.displayName',
      'settings_json.columnSizing.primaryEmail',
      'settings_json.columnVisibility.internalRisk',
      'settings_json.columnVisibility.primaryEmail',
      'settings_json.filters.secretToken',
      'settings_json.filters.status',
      'settings_json.sorting',
    ])
    const serializedUser = JSON.stringify(userPerspectiveProjection.projected)
    expect(serializedUser).not.toContain('OMIT_FILTER_SECRET')
    expect(serializedUser).not.toContain('OMIT_SETTINGS_EXTRA')
    expect(serializedUser).not.toContain('columnVisibility')
    expect(serializedUser).not.toContain('columnSizing')
    expect(serializedUser).not.toContain('sorting')

    const rolePerspectiveProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        role_id: ROLE_ID,
        tenant_id: TENANT_ID,
        organization_id: null,
        table_id: 'sales.orders',
        name: 'Default Sales Ops View',
        settings_json: {
          columnOrder: ['orderNumber', 'status', 'grandTotal'],
          pageSize: 25,
          filters: { channel: 'b2b', privateQuery: 'OMIT_ROLE_FILTER' },
          sorting: [{ id: 'orderNumber', desc: false }],
        },
        is_default: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: null,
        deleted_at: null,
      },
      perspectivesDataExit.gdprReturn!.entities!['perspectives:role_perspective'],
    )

    expect(rolePerspectiveProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      role_id: ROLE_ID,
      organization_id: null,
      table_id: 'sales.orders',
      name: 'Default Sales Ops View',
      settings_json: {
        columnOrder: ['orderNumber', 'status', 'grandTotal'],
        pageSize: 25,
      },
      is_default: false,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: null,
      deleted_at: null,
    })
    expect(rolePerspectiveProjection.omittedFields).toEqual(['tenant_id'])
    expect(rolePerspectiveProjection.omittedNestedPaths).toEqual([
      'settings_json.filters.channel',
      'settings_json.filters.privateQuery',
      'settings_json.sorting',
    ])
    expect(JSON.stringify(rolePerspectiveProjection.projected)).not.toContain('OMIT_ROLE_FILTER')
  })
})
