import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import schedulerDataExit from '../data-exit'
import schedulerDatabase from '../database'
import schedulerPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const JOB_ID = '33333333-3333-4333-8333-333333333333'
const OCCURRENCE_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_PROJECTED_ENTITIES = [
  'scheduler:scheduled_job',
  'scheduler:scheduled_job_execution',
  'scheduler:scheduled_job_occurrence',
]

const EXPECTED_EXCLUDED_ENTITIES = [
  'scheduler:scheduler_trigger_heartbeat',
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

function loadSchedulerOrmAndSnapshot() {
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
      entityId: `scheduler:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('scheduler data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and database declarations intact', () => {
    const validated = validateDataExitDeclaration('scheduler', schedulerDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'scheduler', declaration: schedulerDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('scheduler')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(validated.exclude?.['scheduler:scheduler_trigger_heartbeat']?.reason).toMatch(/no tenant ownership/i)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(schedulerPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'scheduler.staff_attribution',
        tables: ['scheduled_jobs', 'scheduled_job_occurrences', 'scheduled_job_executions'],
      }),
    ])
    expect(Object.keys(schedulerPrivacy.exemptTables ?? {}).sort()).toEqual([
      'scheduler_trigger_heartbeats',
    ])
    expect(schedulerDatabase.tables?.map((entry) => entry.table).sort()).toEqual([
      'scheduled_job_executions',
      'scheduled_job_occurrences',
      'scheduled_jobs',
      'scheduler_trigger_heartbeats',
    ])
  })

  it('classifies 100% of scheduler ORM entities and snapshot tables with strict tenant/org scoping and safe scalar columns', () => {
    const { entities, snapshotTables } = loadSchedulerOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = schedulerDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = schedulerDataExit.exclude ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_PROJECTED_ENTITIES)
    expect(Object.keys(excludedEntities).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))
      const isExcluded = entry.entityId in excludedEntities
      const policy = declaredEntities[entry.entityId]

      expect(isExcluded || Boolean(policy)).toBe(true)
      expect(isExcluded && Boolean(policy)).toBe(false)

      if (entry.tableName === 'scheduler_trigger_heartbeats') {
        expect(isExcluded).toBe(true)
        expect(physicalColumns.has('tenant_id')).toBe(false)
        expect(physicalColumns.has('organization_id')).toBe(false)
        continue
      }

      expect(policy).toBeDefined()
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).toBe(true)
      expect(entry.table.columns.organization_id.nullable).toBe(true)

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

  it('projects safe scheduled_job metadata and omits tenant_id, target_payload, and unknown columns', () => {
    const projection = projectGdprReturnRecord(
      {
        id: JOB_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        scope_type: 'organization',
        name: 'Nightly sync',
        description: 'Runs nightly catalog sync',
        schedule_type: 'cron',
        schedule_value: '0 2 * * *',
        timezone: 'UTC',
        target_type: 'queue',
        target_queue: 'data-sync-import',
        target_command: null,
        target_payload: {
          apiKey: 'OMIT_TARGET_PAYLOAD_SECRET',
          customerEmail: 'OMIT_TARGET_PAYLOAD_PII@example.test',
        },
        require_feature: 'data_sync.run',
        is_enabled: true,
        trigger_revision: 3,
        last_run_at: '2026-12-14T02:00:00.000Z',
        next_run_at: '2026-12-15T02:00:00.000Z',
        source_type: 'user',
        source_module: 'data_sync',
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-14T02:00:01.000Z',
        deleted_at: null,
        created_by_user_id: USER_ID,
        updated_by_user_id: USER_ID,
        extra_column: 'OMIT_EXTRA',
      },
      schedulerDataExit.gdprReturn!.entities!['scheduler:scheduled_job'],
    )

    expect(projection.projected).toEqual({
      id: JOB_ID,
      organization_id: ORG_ID,
      scope_type: 'organization',
      name: 'Nightly sync',
      description: 'Runs nightly catalog sync',
      schedule_type: 'cron',
      schedule_value: '0 2 * * *',
      timezone: 'UTC',
      target_type: 'queue',
      target_queue: 'data-sync-import',
      target_command: null,
      require_feature: 'data_sync.run',
      is_enabled: true,
      trigger_revision: 3,
      last_run_at: '2026-12-14T02:00:00.000Z',
      next_run_at: '2026-12-15T02:00:00.000Z',
      source_type: 'user',
      source_module: 'data_sync',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-14T02:00:01.000Z',
      deleted_at: null,
      created_by_user_id: USER_ID,
      updated_by_user_id: USER_ID,
    })
    expect(projection.omittedFields).toEqual([
      'extra_column',
      'target_payload',
      'tenant_id',
    ])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_TARGET_PAYLOAD_SECRET')
    expect(serialized).not.toContain('OMIT_TARGET_PAYLOAD_PII')
    expect(serialized).not.toContain('OMIT_EXTRA')
  })

  it('projects safe scheduled_job_occurrence metadata and omits tenant_id, lease_owner, and lease_expires_at', () => {
    const projection = projectGdprReturnRecord(
      {
        id: OCCURRENCE_ID,
        scheduled_job_id: JOB_ID,
        tenant_id: TENANT_ID,
        organization_id: null,
        scope_type: 'tenant',
        trigger_revision: 3,
        scheduled_at: '2026-12-14T02:00:00.000Z',
        delivery_state: 'accepted',
        execution_state: 'failed',
        lease_owner: 'scheduler-ctrl-pod-OMIT_HOST_ID',
        lease_expires_at: '2026-12-14T02:05:00.000Z',
        attempt_count: 2,
        next_retry_at: null,
        claimed_at: '2026-12-14T02:00:01.000Z',
        settled_at: '2026-12-14T02:00:04.000Z',
        attention_reason: 'execution_error',
        queue_job_id: 'bullmq-job-42',
        trigger_source: 'manual',
        triggered_by_user_id: USER_ID,
        created_at: '2026-12-14T02:00:00.000Z',
        updated_at: '2026-12-14T02:00:04.000Z',
      },
      schedulerDataExit.gdprReturn!.entities!['scheduler:scheduled_job_occurrence'],
    )

    expect(projection.projected).toEqual({
      id: OCCURRENCE_ID,
      scheduled_job_id: JOB_ID,
      organization_id: null,
      scope_type: 'tenant',
      trigger_revision: 3,
      scheduled_at: '2026-12-14T02:00:00.000Z',
      delivery_state: 'accepted',
      execution_state: 'failed',
      attempt_count: 2,
      next_retry_at: null,
      claimed_at: '2026-12-14T02:00:01.000Z',
      settled_at: '2026-12-14T02:00:04.000Z',
      attention_reason: 'execution_error',
      queue_job_id: 'bullmq-job-42',
      trigger_source: 'manual',
      triggered_by_user_id: USER_ID,
      created_at: '2026-12-14T02:00:00.000Z',
      updated_at: '2026-12-14T02:00:04.000Z',
    })
    expect(projection.omittedFields).toEqual([
      'lease_expires_at',
      'lease_owner',
      'tenant_id',
    ])
    expect(JSON.stringify(projection.projected)).not.toContain('OMIT_HOST_ID')
  })
})
