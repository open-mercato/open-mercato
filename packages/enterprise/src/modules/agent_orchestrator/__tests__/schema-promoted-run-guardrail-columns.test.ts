import fs from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import * as entities from '../data/entities'
import { readMigrationsSql } from './helpers/migrations'

const MODULE_ROOT = path.resolve(__dirname, '..')

type SnapshotIndex = { keyName: string; columnNames: string[]; unique: boolean; expression?: string }
type SnapshotTable = {
  name: string
  columns: Record<string, { name: string; type: string; nullable: boolean; default: string | null }>
  indexes: SnapshotIndex[]
}

function loadTable(name: string): SnapshotTable {
  const snapshot = JSON.parse(
    fs.readFileSync(path.join(MODULE_ROOT, 'migrations', '.snapshot-open-mercato.json'), 'utf8'),
  ) as { tables: SnapshotTable[] }
  const table = snapshot.tables.find((candidate) => candidate.name === name)
  if (!table) throw new Error(`Missing table ${name} in snapshot`)
  return table
}

function entityMeta(tableName: string) {
  void entities
  const meta = Object.values(MetadataStorage.getMetadata()).find((candidate) => candidate.tableName === tableName)
  if (!meta) throw new Error(`Missing entity metadata for ${tableName}`)
  return meta
}

function entityColumns(tableName: string): string[] {
  const toSnake = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return Object.entries(entityMeta(tableName).properties)
    .flatMap(([key, prop]) => {
      if (prop.kind === 'embedded') return []
      return [prop.fieldNames?.[0] ?? toSnake(prop.name ?? key)]
    })
    .sort()
}

function entityIndexNames(tableName: string): string[] {
  const meta = entityMeta(tableName)
  return [...meta.indexes, ...meta.uniques].map((index) => String(index.name)).sort()
}

const PROMOTED_RUN_COLUMNS: Record<string, { type: string; nullable: boolean }> = {
  invoker_kind: { type: 'varchar(32)', nullable: true },
  invoker_user_id: { type: 'uuid', nullable: true },
  invoker_api_key_id: { type: 'uuid', nullable: true },
  invoker_owner_user_id: { type: 'uuid', nullable: true },
  principal_id: { type: 'uuid', nullable: true },
  principal_user_id: { type: 'uuid', nullable: true },
  on_behalf_of_user_id: { type: 'uuid', nullable: true },
  entry_point: { type: 'varchar(32)', nullable: true },
  channel: { type: 'varchar(32)', nullable: true },
  correlation_id: { type: 'varchar(128)', nullable: true },
  definition_hash: { type: 'varchar(100)', nullable: true },
  capture_level: { type: 'varchar(16)', nullable: true },
  raw_output_key: { type: 'varchar(500)', nullable: true },
  integrity_outcome: { type: 'varchar(32)', nullable: true },
  artifact_capture_failed_count: { type: 'int', nullable: false },
  artifact_capture_failure_reason: { type: 'varchar(200)', nullable: true },
}

const PROMOTED_CHECK_COLUMNS: Record<string, { type: string; nullable: boolean }> = {
  rule_id: { type: 'varchar(100)', nullable: true },
  outcome: { type: 'varchar(32)', nullable: true },
  holds_auto_approval: { type: 'boolean', nullable: false },
  dropped_count: { type: 'int', nullable: true },
  repaired_count: { type: 'int', nullable: true },
  shadow: { type: 'boolean', nullable: false },
}

describe('promoted agent run and guardrail columns: entity, migration and snapshot sync', () => {
  const upSql = readMigrationsSql('up')
  const downSql = readMigrationsSql('down')

  it.each(['agent_runs', 'agent_guardrail_checks', 'agent_guardrail_sets'])(
    'keeps the %s snapshot columns and indexes aligned with the entity',
    (tableName) => {
      const table = loadTable(tableName)
      const snapshotColumns = Object.keys(table.columns).sort()
      for (const column of entityColumns(tableName)) expect(snapshotColumns).toContain(column)
      const snapshotIndexNames = table.indexes.map((index) => index.keyName)
      expect(snapshotIndexNames).toEqual(expect.arrayContaining(entityIndexNames(tableName)))
    },
  )

  it('adds every promoted run column with its declared type', () => {
    const table = loadTable('agent_runs')
    for (const [column, expected] of Object.entries(PROMOTED_RUN_COLUMNS)) {
      expect(table.columns[column]).toMatchObject(expected)
      expect(upSql).toContain(`add column "${column}" ${expected.type}`)
      expect(downSql).toContain(`drop column "${column}"`)
    }
    expect(table.columns.artifact_capture_failed_count.default).toBe('0')
  })

  it.each([
    ['agent_runs_org_correlation_idx', '("organization_id", "correlation_id") where "correlation_id" is not null'],
    ['agent_runs_org_invoker_user_created_idx', '("organization_id", "invoker_user_id", "created_at") where "invoker_user_id" is not null'],
    ['agent_runs_org_entry_point_created_idx', '("organization_id", "entry_point", "created_at") where "entry_point" is not null'],
    ['agent_runs_org_integrity_outcome_created_idx', '("organization_id", "integrity_outcome", "created_at") where "integrity_outcome" is not null'],
  ])('creates the partial org-scoped run index %s', (keyName, definition) => {
    const statement = `create index "${keyName}" on "agent_runs" ${definition}`
    expect(upSql).toContain(statement)
    expect(loadTable('agent_runs').indexes.find((index) => index.keyName === keyName)?.expression).toBe(statement)
    expect(downSql).toContain(`drop index if exists "${keyName}"`)
  })

  it('adds the typed guardrail check columns and their indexes', () => {
    const table = loadTable('agent_guardrail_checks')
    for (const [column, expected] of Object.entries(PROMOTED_CHECK_COLUMNS)) {
      expect(table.columns[column]).toMatchObject(expected)
    }
    expect(table.columns.holds_auto_approval.default).toBe('false')
    expect(table.columns.shadow.default).toBe('false')
    expect(table.indexes.find((index) => index.keyName === 'agent_guardrail_checks_kind_result_outcome_idx')).toMatchObject({
      columnNames: ['tenant_id', 'organization_id', 'kind', 'result', 'outcome'],
      unique: false,
    })
    expect(upSql).toContain(
      'create index "agent_guardrail_checks_run_holds_idx" on "agent_guardrail_checks" ("tenant_id", "organization_id", "agent_run_id", "holds_auto_approval") where "holds_auto_approval" = true',
    )
  })

  it('moves first-class check attributes out of evidence when backfilling', () => {
    expect(upSql).toContain(`"rule_id" = left(nullif("evidence"->>'ruleId', ''), 100)`)
    expect(upSql).toContain(`"holds_auto_approval" = coalesce(("evidence"->>'holdsAutoApproval') = 'true', false)`)
    expect(upSql).toContain(
      `"evidence" = nullif("evidence" - 'ruleId' - 'outcome' - 'holdsAutoApproval' - 'dropped' - 'repaired' - 'shadow', '{}'::jsonb)`,
    )
  })

  it('casts backfilled counts only for in-range JSON numbers, flooring like the runtime', () => {
    expect(upSql).toContain(
      `"dropped_count" = case when jsonb_typeof("evidence"->'dropped') = 'number' then case when ("evidence"->>'dropped')::numeric between 0 and 2147483647 then floor(("evidence"->>'dropped')::numeric)::int end end`,
    )
    expect(upSql).not.toMatch(/::numeric::int/)
  })

  it('scopes the run backfills to the run tenant and organization', () => {
    expect(upSql).toContain(`"manifest"."name" = 'run.manifest'`)
    expect(upSql).toContain(`"manifest"."tenant_id" = "run"."tenant_id"`)
    expect(upSql).toContain(`"capture"."name" = 'artifact.capture'`)
    expect(upSql).toContain(`"tally"."organization_id" = "run"."organization_id"`)
  })

  it('discriminates guardrail sets by kind in the unique key', () => {
    const table = loadTable('agent_guardrail_sets')
    expect(table.columns.kind).toMatchObject({ type: 'varchar(32)', nullable: false, default: "'grounding'" })
    expect(table.indexes.find((index) => index.keyName === 'agent_guardrail_sets_version_uq')).toMatchObject({
      unique: true,
      columnNames: ['organization_id', 'kind', 'capability', 'version'],
    })
    expect(upSql).toContain(`update "agent_guardrail_sets" set "kind" = 'integrity' where "body"->>'kind' = 'integrity'`)
    expect(upSql).toContain(
      'add constraint "agent_guardrail_sets_version_uq" unique ("organization_id", "kind", "capability", "version")',
    )
  })
})
