import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import progressDataExit from '../data-exit'
import progressPrivacy from '../privacy'
import {
  DEFAULT_PROGRESS_JOBS_RETENTION_DAYS,
  PROGRESS_JOBS_TABLE,
} from '../lib/retention'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PARENT_JOB_ID = '44444444-4444-4444-8444-444444444444'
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

function loadProgressOrmAndSnapshot() {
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
      entityId: `progress:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('progress data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and retention contracts intact', () => {
    const validated = validateDataExitDeclaration('progress', progressDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'progress', declaration: progressDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('progress')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(progressPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'progress.staff_attribution',
        subjectKinds: ['auth:user'],
        identifierKinds: ['user_id'],
        tables: ['progress_jobs'],
        handler: 'progressActorPrivacyHandler',
        capabilities: ['erase', 'retention'],
      }),
    ])
    expect(PROGRESS_JOBS_TABLE).toBe('progress_jobs')
    expect(DEFAULT_PROGRESS_JOBS_RETENTION_DAYS).toBe(90)
  })

  it('covers 100% of progress ORM entities and snapshot tables with strict nullable-org isolation and default-deny opaque columns', () => {
    const { entities, snapshotTables } = loadProgressOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const declaredEntities = progressDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(['progress:progress_job'])

    const entry = entities[0]
    const policy = declaredEntities[entry.entityId]
    expect(policy).toBeDefined()
    const physicalColumns = new Set(Object.keys(entry.table.columns))

    // progress_jobs carries non-null tenant_id and nullable organization_id;
    // leaving includeTenantSharedRowsInOrgScope unset isolates org-scoped runs.
    expect(physicalColumns.has('tenant_id')).toBe(true)
    expect(physicalColumns.has('organization_id')).toBe(true)
    expect(entry.table.columns.tenant_id.nullable).toBeFalsy()
    expect(entry.table.columns.organization_id.nullable).toBe(true)

    for (const field of policy.allowFields) {
      expect(physicalColumns.has(field)).toBe(true)
      expect(field).not.toBe('tenant_id')
      expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
      expect(entry.table.columns[field].type).not.toBe('bytea')
      expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
    }

    expect(policy.allowNestedPaths).toBeUndefined()
  })

  it('projects safe progress_job lifecycle fields and omits result_summary, error_message, error_stack, meta, and tenant_id', () => {
    const orgScopedProjection = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        job_type: 'data_sync.import',
        name: 'Catalog Product Sync',
        description: 'Imports catalog entries',
        status: 'failed',
        progress_percent: 65,
        processed_count: 65,
        total_count: 100,
        eta_seconds: 12,
        started_by_user_id: USER_ID,
        started_at: '2026-12-01T10:00:00.000Z',
        heartbeat_at: '2026-12-01T10:01:00.000Z',
        finished_at: '2026-12-01T10:02:00.000Z',
        result_summary: { failedIds: ['OMIT_RESULT_PAYLOAD'], secretUrl: 'https://internal.example.test' },
        error_message: 'Upstream failure with OMIT_ERROR_MESSAGE',
        error_stack: 'Error: OMIT_STACK_TRACE\n    at /srv/app/worker.ts:42:10',
        meta: { nonRestartable: true, providerToken: 'OMIT_META_SECRET' },
        cancellable: true,
        cancelled_by_user_id: null,
        cancel_requested_at: null,
        parent_job_id: PARENT_JOB_ID,
        partition_index: 1,
        partition_count: 4,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_at: '2026-12-01T09:59:00.000Z',
        updated_at: '2026-12-01T10:02:00.000Z',
        extra_column: 'OMIT_EXTRA',
      },
      progressDataExit.gdprReturn!.entities!['progress:progress_job'],
    )

    expect(orgScopedProjection.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      job_type: 'data_sync.import',
      name: 'Catalog Product Sync',
      description: 'Imports catalog entries',
      status: 'failed',
      progress_percent: 65,
      processed_count: 65,
      total_count: 100,
      eta_seconds: 12,
      started_by_user_id: USER_ID,
      started_at: '2026-12-01T10:00:00.000Z',
      heartbeat_at: '2026-12-01T10:01:00.000Z',
      finished_at: '2026-12-01T10:02:00.000Z',
      cancellable: true,
      cancelled_by_user_id: null,
      cancel_requested_at: null,
      parent_job_id: PARENT_JOB_ID,
      partition_index: 1,
      partition_count: 4,
      organization_id: ORG_ID,
      created_at: '2026-12-01T09:59:00.000Z',
      updated_at: '2026-12-01T10:02:00.000Z',
    })
    expect(orgScopedProjection.omittedFields).toEqual([
      'error_message',
      'error_stack',
      'extra_column',
      'meta',
      'result_summary',
      'tenant_id',
    ])
    const serialized = JSON.stringify(orgScopedProjection.projected)
    expect(serialized).not.toContain('OMIT_RESULT_PAYLOAD')
    expect(serialized).not.toContain('OMIT_ERROR_MESSAGE')
    expect(serialized).not.toContain('OMIT_STACK_TRACE')
    expect(serialized).not.toContain('OMIT_META_SECRET')
  })
})
