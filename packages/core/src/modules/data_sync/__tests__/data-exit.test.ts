import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import dataSyncDataExit from '../data-exit'
import dataSyncPrivacy from '../privacy'
import {
  DEFAULT_SYNC_RUNS_RETENTION_DAYS,
  SYNC_RUNS_TABLE,
} from '../lib/retention'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PROGRESS_JOB_ID = '33333333-3333-4333-8333-333333333333'
const SCHEDULED_JOB_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'data_sync:sync_cursor',
  'data_sync:sync_mapping',
  'data_sync:sync_run',
  'data_sync:sync_schedule',
]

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

function loadDataSyncOrmAndSnapshot() {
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
      entityId: `data_sync:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('data_sync data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and retention contracts intact', () => {
    const validated = validateDataExitDeclaration('data_sync', dataSyncDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'data_sync', declaration: dataSyncDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('data_sync')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(dataSyncPrivacy.dataClasses).toEqual([])
    expect(Object.keys(dataSyncPrivacy.exemptTables ?? {}).sort()).toEqual([
      'sync_cursors',
      'sync_mappings',
      'sync_runs',
      'sync_schedules',
    ])
    expect(SYNC_RUNS_TABLE).toBe('sync_runs')
    expect(DEFAULT_SYNC_RUNS_RETENTION_DAYS).toBe(90)
  })

  it('covers 100% of data_sync ORM entities and snapshot tables with strict scoping and default-deny opaque columns', () => {
    const { entities, snapshotTables } = loadDataSyncOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = dataSyncDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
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
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('projects safe sync_run counters and omits cursor, initial_cursor, last_error, and parameters', () => {
    const projection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        integration_id: 'sync_akeneo',
        entity_type: 'products',
        direction: 'import',
        status: 'failed',
        cursor: '{"nextUrl":"https://pim.example.test/api/rest/v1/products?search_after=OMIT_CURSOR_TOKEN"}',
        initial_cursor: '{"nextUrl":"https://pim.example.test/api/rest/v1/products?search_after=OMIT_INITIAL_TOKEN"}',
        created_count: 10,
        updated_count: 4,
        skipped_count: 1,
        failed_count: 2,
        batches_completed: 3,
        last_error: 'HTTP 401 upstream response body OMIT_ERROR_BODY',
        progress_job_id: PROGRESS_JOB_ID,
        job_id: 'queue-job-1',
        triggered_by: 'staff-1',
        parameters: { apiEndpoint: 'https://internal.example.test', filterToken: 'OMIT_PARAM_SECRET' },
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
        deleted_at: null,
        extra_column: 'OMIT_EXTRA',
      },
      dataSyncDataExit.gdprReturn!.entities!['data_sync:sync_run'],
    )

    expect(projection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      integration_id: 'sync_akeneo',
      entity_type: 'products',
      direction: 'import',
      status: 'failed',
      created_count: 10,
      updated_count: 4,
      skipped_count: 1,
      failed_count: 2,
      batches_completed: 3,
      progress_job_id: PROGRESS_JOB_ID,
      job_id: 'queue-job-1',
      triggered_by: 'staff-1',
      organization_id: ORG_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:05:00.000Z',
      deleted_at: null,
    })
    expect(projection.omittedFields).toEqual([
      'cursor',
      'extra_column',
      'initial_cursor',
      'last_error',
      'parameters',
      'tenant_id',
    ])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_CURSOR_TOKEN')
    expect(serialized).not.toContain('OMIT_INITIAL_TOKEN')
    expect(serialized).not.toContain('OMIT_ERROR_BODY')
    expect(serialized).not.toContain('OMIT_PARAM_SECRET')
  })

  it('projects sync_cursor, sync_mapping, and sync_schedule while omitting opaque cursor and mapping payloads', () => {
    const cursorProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        integration_id: 'sync_akeneo',
        entity_type: 'products',
        direction: 'import',
        cursor: '{"nextUrl":"https://pim.example.test/api?token=OMIT_SHARED_CURSOR"}',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        updated_at: '2026-12-01T10:05:00.000Z',
      },
      dataSyncDataExit.gdprReturn!.entities!['data_sync:sync_cursor'],
    )

    expect(cursorProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      integration_id: 'sync_akeneo',
      entity_type: 'products',
      direction: 'import',
      organization_id: ORG_ID,
      updated_at: '2026-12-01T10:05:00.000Z',
    })
    expect(cursorProjection.omittedFields).toEqual(['cursor', 'tenant_id'])
    expect(JSON.stringify(cursorProjection.projected)).not.toContain('OMIT_SHARED_CURSOR')

    const mappingProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        integration_id: 'sync_excel',
        entity_type: 'customers.person',
        mapping: {
          matchStrategy: 'email',
          fields: [{ externalField: 'email', localField: 'primaryEmail', defaultValue: 'OMIT_MAPPING_DEFAULT' }],
        },
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      dataSyncDataExit.gdprReturn!.entities!['data_sync:sync_mapping'],
    )

    expect(mappingProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      integration_id: 'sync_excel',
      entity_type: 'customers.person',
      organization_id: ORG_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
    })
    expect(mappingProjection.omittedFields).toEqual(['mapping', 'tenant_id'])
    expect(JSON.stringify(mappingProjection.projected)).not.toContain('OMIT_MAPPING_DEFAULT')

    const scheduleProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
        integration_id: 'sync_akeneo',
        entity_type: 'products',
        direction: 'import',
        schedule_type: 'cron',
        schedule_value: '0 * * * *',
        timezone: 'UTC',
        full_sync: false,
        is_enabled: true,
        scheduled_job_id: SCHEDULED_JOB_ID,
        last_run_at: '2026-12-02T09:00:00.000Z',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T09:00:00.000Z',
        deleted_at: null,
      },
      dataSyncDataExit.gdprReturn!.entities!['data_sync:sync_schedule'],
    )

    expect(scheduleProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
      integration_id: 'sync_akeneo',
      entity_type: 'products',
      direction: 'import',
      schedule_type: 'cron',
      schedule_value: '0 * * * *',
      timezone: 'UTC',
      full_sync: false,
      is_enabled: true,
      scheduled_job_id: SCHEDULED_JOB_ID,
      last_run_at: '2026-12-02T09:00:00.000Z',
      organization_id: ORG_ID,
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T09:00:00.000Z',
      deleted_at: null,
    })
    expect(scheduleProjection.omittedFields).toEqual(['tenant_id'])
  })
})
