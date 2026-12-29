import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import dictionariesDataExit from '../data-exit'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadDictionariesOrmAndSnapshot() {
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
      entityId: `dictionaries:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('dictionaries data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('dictionaries', dictionariesDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'dictionaries', declaration: dictionariesDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('dictionaries')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
  })

  it('covers 100% of dictionaries ORM entities and migration snapshot tables with exact column parity and org scope', () => {
    const { entities, snapshotTables } = loadDictionariesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = dictionariesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'dictionaries:dictionary',
      'dictionaries:dictionary_entry',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every dictionaries table is strictly tenant + organization scoped.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^(jsonb?|bytea)$/)
      }
      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('projects dictionary and dictionary_entry records while omitting tenant_id and unreviewed fields', () => {
    const dictionaryProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        key: 'industry',
        name: 'Industries',
        description: 'Industry list',
        is_system: false,
        is_active: true,
        manager_visibility: 'default',
        entry_sort_mode: 'label_asc',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        unreviewed_extra: 'OMIT_ME',
      },
      dictionariesDataExit.gdprReturn!.entities!['dictionaries:dictionary'],
    )

    expect(dictionaryProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      key: 'industry',
      name: 'Industries',
      description: 'Industry list',
      is_system: false,
      is_active: true,
      manager_visibility: 'default',
      entry_sort_mode: 'label_asc',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(dictionaryProjected.omittedFields).toEqual(['tenant_id', 'unreviewed_extra'])

    const entryProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        dictionary_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        value: 'manufacturing',
        normalized_value: 'manufacturing',
        label: 'Manufacturing',
        color: '#2563eb',
        icon: 'factory',
        position: 1,
        is_default: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        unreviewed_blob: { secret: 'OMIT_BLOB' },
      },
      dictionariesDataExit.gdprReturn!.entities!['dictionaries:dictionary_entry'],
    )

    expect(entryProjected.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      dictionary_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      value: 'manufacturing',
      normalized_value: 'manufacturing',
      label: 'Manufacturing',
      color: '#2563eb',
      icon: 'factory',
      position: 1,
      is_default: false,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(entryProjected.omittedFields).toEqual(['tenant_id', 'unreviewed_blob'])
  })
})
