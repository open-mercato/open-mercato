import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import currenciesDataExit from '../data-exit'
import currenciesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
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

function loadCurrenciesOrmAndSnapshot() {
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
      entityId: `currencies:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('currencies data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, stays inert, and preserves standard export and privacy registration', () => {
    const validated = validateDataExitDeclaration('currencies', currenciesDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'currencies', declaration: currenciesDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('currencies')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(currenciesPrivacy.dataClasses).toEqual([])
    expect(Object.keys(currenciesPrivacy.exemptTables ?? {}).sort()).toEqual([
      'currencies',
      'currency_fetch_configs',
      'exchange_rates',
    ])
  })

  it('covers 100% of currencies ORM entities and migration snapshot tables with strict tenant+org isolation and safe columns', () => {
    const { entities, snapshotTables } = loadCurrenciesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(3)

    const declaredEntities = currenciesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'currencies:currency',
      'currencies:currency_fetch_config',
      'currencies:exchange_rate',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Strict tenant + organization isolation across all three tables.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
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

    // Explicitly verify omitted opaque / internal / diagnostic columns are never allowlisted.
    expect(declaredEntities['currencies:exchange_rate'].allowFields).not.toContain('undo_lineage')
    expect(declaredEntities['currencies:exchange_rate'].allowFields).not.toContain('metadata')
    expect(declaredEntities['currencies:currency_fetch_config'].allowFields).not.toContain('config')
    expect(declaredEntities['currencies:currency_fetch_config'].allowFields).not.toContain('last_sync_message')
  })

  it('projects currency definitions while omitting tenant_id and unreviewed fields', () => {
    const result = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        code: 'EUR',
        name: 'Euro',
        symbol: '€',
        decimal_places: 2,
        thousands_separator: ',',
        decimal_separator: '.',
        is_base: true,
        is_active: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        unreviewed_extra: 'OMIT_ME',
      },
      currenciesDataExit.gdprReturn!.entities!['currencies:currency'],
    )

    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      code: 'EUR',
      name: 'Euro',
      symbol: '€',
      decimal_places: 2,
      thousands_separator: ',',
      decimal_separator: '.',
      is_base: true,
      is_active: true,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['tenant_id', 'unreviewed_extra'])
    expect(result.omittedNestedPaths).toEqual([])
  })

  it('projects exchange rates with reviewed NBP metadata leaves while omitting undo_lineage and unreviewed metadata keys', () => {
    const result = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        from_currency_code: 'EUR',
        to_currency_code: 'PLN',
        rate: '4.2850',
        date: '2026-12-10T00:00:00.000Z',
        source: 'NBP',
        type: 'buy',
        external_reference: '240/C/NBP/2026',
        undo_lineage: {
          restoredUpdatedAt: '2026-12-09T00:00:00.000Z',
          writtenUpdatedAt: '2026-12-10T00:00:00.000Z',
        },
        metadata: {
          table: 'C',
          tableNo: '240/C/NBP/2026',
          tradingDate: '2026-12-09',
          arbitraryNote: 'OMIT_USER_METADATA',
          nested: { secretKey: 'OMIT_NESTED' },
        },
        is_active: true,
        created_at: '2026-12-10T08:00:00.000Z',
        updated_at: '2026-12-10T08:00:00.000Z',
        deleted_at: null,
      },
      currenciesDataExit.gdprReturn!.entities!['currencies:exchange_rate'],
    )

    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      organization_id: ORG_ID,
      from_currency_code: 'EUR',
      to_currency_code: 'PLN',
      rate: '4.2850',
      date: '2026-12-10T00:00:00.000Z',
      source: 'NBP',
      type: 'buy',
      external_reference: '240/C/NBP/2026',
      metadata: {
        table: 'C',
        tableNo: '240/C/NBP/2026',
        tradingDate: '2026-12-09',
      },
      is_active: true,
      created_at: '2026-12-10T08:00:00.000Z',
      updated_at: '2026-12-10T08:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['tenant_id', 'undo_lineage'])
    expect(result.omittedNestedPaths).toEqual([
      'metadata.arbitraryNote',
      'metadata.nested.secretKey',
    ])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('OMIT_')
    expect(serialized).not.toContain('restoredUpdatedAt')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects fetch configs while omitting opaque config jsonb and unredacted last_sync_message', () => {
    const result = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        provider: 'NBP',
        is_enabled: true,
        sync_time: '09:00',
        last_sync_at: '2026-12-10T09:00:00.000Z',
        last_sync_status: 'error',
        last_sync_message: 'HTTP 401 from https://rates.internal?apiKey=SECRET_LEAK',
        last_sync_count: 0,
        config: {
          endpointUrl: 'https://rates.internal/feed',
          headers: { authorization: 'Bearer SECRET_TOKEN' },
        },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-10T09:00:00.000Z',
      },
      currenciesDataExit.gdprReturn!.entities!['currencies:currency_fetch_config'],
    )

    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      organization_id: ORG_ID,
      provider: 'NBP',
      is_enabled: true,
      sync_time: '09:00',
      last_sync_at: '2026-12-10T09:00:00.000Z',
      last_sync_status: 'error',
      last_sync_count: 0,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-10T09:00:00.000Z',
    })
    expect(result.omittedFields).toEqual(['config', 'last_sync_message', 'tenant_id'])
    expect(result.omittedNestedPaths).toEqual([])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('SECRET_LEAK')
    expect(serialized).not.toContain('SECRET_TOKEN')
    expect(serialized).not.toContain(TENANT_ID)
  })
})
