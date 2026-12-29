import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import syncExcelDataExit from '../data-exit'
import syncExcelPrivacy from '../privacy'
import {
  DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS,
  SYNC_EXCEL_UPLOADS_TABLE,
} from '../lib/retention'
import { SYNC_EXCEL_UPLOAD_OWNER, SYNC_EXCEL_UPLOAD_PARTITION } from '../lib/upload-storage'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ATTACHMENT_ID = '33333333-3333-4333-8333-333333333333'
const SYNC_RUN_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Reviewed primitive string[] JSONB column storing parsed spreadsheet column headers.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['headers'])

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

function loadSyncExcelOrmAndSnapshot() {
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
      entityId: `sync_excel:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('sync_excel data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy, retention, and attachment-backed storage contracts intact', () => {
    const validated = validateDataExitDeclaration('sync_excel', syncExcelDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'sync_excel', declaration: syncExcelDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('sync_excel')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    // Source CSV files are stored in attachments:attachment (privateAttachments) and returned via attachments.files.
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(syncExcelPrivacy.dataClasses).toEqual([])
    expect(Object.keys(syncExcelPrivacy.exemptTables ?? {}).sort()).toEqual(['sync_excel_uploads'])
    expect(SYNC_EXCEL_UPLOADS_TABLE).toBe('sync_excel_uploads')
    expect(DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS).toBe(30)
    expect(SYNC_EXCEL_UPLOAD_OWNER).toBe('sync_excel:upload')
    expect(SYNC_EXCEL_UPLOAD_PARTITION).toBe('privateAttachments')
  })

  it('covers 100% of sync_excel ORM entities and snapshot tables with strict scoping and primitive-array-only JSONB allowlisting', () => {
    const { entities, snapshotTables } = loadSyncExcelOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const declaredEntities = syncExcelDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(['sync_excel:sync_excel_upload'])

    const entry = entities[0]
    const policy = declaredEntities[entry.entityId]
    expect(policy).toBeDefined()
    const physicalColumns = new Set(Object.keys(entry.table.columns))

    expect(physicalColumns.has('tenant_id')).toBe(true)
    expect(physicalColumns.has('organization_id')).toBe(true)
    expect(entry.table.columns.tenant_id.nullable).toBeFalsy()
    expect(entry.table.columns.organization_id.nullable).toBeFalsy()

    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(field).not.toBe('sample_rows')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(entry.table.columns[field].type).not.toBe('bytea')
      if (/^jsonb?$/.test(entry.table.columns[field].type)) {
        expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
      }
    }

    expect(policy.allowNestedPaths).toBeUndefined()
  })

  it('projects safe upload metadata and primitive headers while omitting sample_rows and tenant_id', () => {
    const projection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        attachment_id: ATTACHMENT_ID,
        filename: 'contacts.csv',
        mime_type: 'text/csv',
        file_size: 2048,
        entity_type: 'customers.person',
        delimiter: ',',
        encoding: 'utf-8',
        headers: ['first_name', 'last_name', 'email'],
        sample_rows: [
          { first_name: 'Alice', last_name: 'Example', email: 'OMIT_SAMPLE_ROW_EMAIL@example.test' },
        ],
        total_rows: 120,
        status: 'completed',
        sync_run_id: SYNC_RUN_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      syncExcelDataExit.gdprReturn!.entities!['sync_excel:sync_excel_upload'],
    )

    expect(projection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      attachment_id: ATTACHMENT_ID,
      filename: 'contacts.csv',
      mime_type: 'text/csv',
      file_size: 2048,
      entity_type: 'customers.person',
      delimiter: ',',
      encoding: 'utf-8',
      headers: ['first_name', 'last_name', 'email'],
      total_rows: 120,
      status: 'completed',
      sync_run_id: SYNC_RUN_ID,
      organization_id: ORG_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:05:00.000Z',
    })
    expect(projection.omittedFields).toEqual(['extra_column', 'sample_rows', 'tenant_id'])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_SAMPLE_ROW_EMAIL')
    expect(serialized).not.toContain('sample_rows')
  })
})
