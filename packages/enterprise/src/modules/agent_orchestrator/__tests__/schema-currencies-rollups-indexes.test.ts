import fs from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import * as entities from '../data/entities'
import { readMigrationsSql } from './helpers/migrations'

const MODULE_ROOT = path.resolve(__dirname, '..')

type SnapshotIndex = {
  keyName: string
  columnNames: string[]
  unique: boolean
  constraint: boolean
  expression?: string
}

type SnapshotTable = {
  name: string
  columns: Record<string, { name: string; type: string; nullable: boolean; mappedType: string }>
  indexes: SnapshotIndex[]
}

type SnapshotDoc = {
  tables: SnapshotTable[]
}

function loadSnapshot(): SnapshotDoc {
  return JSON.parse(
    fs.readFileSync(path.join(MODULE_ROOT, 'migrations', '.snapshot-open-mercato.json'), 'utf8'),
  ) as SnapshotDoc
}

function tableOf(snapshot: SnapshotDoc, name: string): SnapshotTable {
  const found = snapshot.tables.find((table) => table.name === name)
  if (!found) throw new Error(`Missing table ${name} in snapshot`)
  return found
}

function indexNamesOf(table: SnapshotTable): Set<string> {
  return new Set(table.indexes.map((index) => index.keyName))
}

describe('agent_orchestrator schema, stacked migration, and snapshot sync', () => {
  void entities
  const upSql = readMigrationsSql('up')
  const downSql = readMigrationsSql('down')
  const snapshot = loadSnapshot()

  const moneyColumnNames = ['amount', 'currency_code', 'currency_decimal_places']

  it('keeps every entity table and column aligned with the MikroORM snapshot', () => {
    const metadataList = Object.values(MetadataStorage.getMetadata())
    const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))
    const entityTables = [
      'agent_runs',
      'agent_spans',
      'agent_tool_calls',
      'agent_corrections',
      'agent_eval_cases',
      'agent_eval_assertions',
      'agent_eval_results',
      'agent_metric_rollups',
      'agent_run_sessions',
      'agent_guardrail_checks',
      'agent_guardrail_sets',
      'agent_principals',
      'agent_delegation_grants',
      'agent_proposals',
      'agent_context_bundles',
      'process_definitions',
      'process_instances',
      'agent_settings',
      'agent_run_artifacts',
      'agent_eval_suite_runs',
      'agent_eval_case_runs',
    ]

    for (const tableName of entityTables) {
      const meta = metadataList.find((candidate) => candidate.tableName === tableName)
      expect(meta).toBeDefined()
      const snapTable = snapshotByTable.get(tableName)
      expect(snapTable).toBeDefined()
      const toSnake = (value: string) =>
        value
          .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
          .replace(/\W+/g, '_')
          .replace(/_{2,}/g, '_')
          .replace(/(?:^_+|_+$)/g, '')
          .toLowerCase()
      const entityColumns = new Set(
        Object.entries(meta?.properties ?? {}).flatMap(([key, prop]) => {
          const column = prop.fieldName ?? toSnake(prop.name ?? key)
          if (prop.kind !== 'embedded') return [column]
          const prefix = typeof prop.prefix === 'string' ? prop.prefix : `${column}_`
          return moneyColumnNames.map((name) => `${prefix}${name}`)
        }),
      )
      const snapshotColumns = new Set(Object.keys(snapTable?.columns ?? {}))
      expect(Array.from(entityColumns).sort()).toEqual(Array.from(snapshotColumns).sort())
    }
  })

  it('leaves the process currency columns to the cost accounting and subject currency migrations', () => {
    const pi = tableOf(snapshot, 'process_instances')
    expect(pi.columns.currency).toMatchObject({ type: 'varchar(3)', nullable: true })
    expect(pi.columns.subject_currency).toMatchObject({ type: 'varchar(3)', nullable: true })
    expect(pi.columns.cost_currency).toBeUndefined()
    const ownMigration = fs.readFileSync(
      path.join(MODULE_ROOT, 'migrations', 'Migration20261214120000_agent_orchestrator_currencies_rollups_indexes.ts'),
      'utf8',
    )
    expect(ownMigration).not.toMatch(/"(subject_currency|cost_currency|currency)" = |(add|drop) column "(subject_currency|cost_currency)"/)
  })

  it('backfills existing tenant encryption maps with every newly encrypted field', () => {
    const expected: Array<[string, string[]]> = [
      ['agent_orchestrator:agent_run', ['error_message']],
      ['agent_orchestrator:agent_proposal', ['disposition_reason']],
      ['agent_orchestrator:agent_correction', ['proposed_value', 'corrected_value', 'reason']],
      ['agent_orchestrator:agent_run_session', ['outcome']],
      ['agent_orchestrator:agent_tool_call', ['error_message']],
    ]
    for (const [entityId, fields] of expected) {
      expect(upSql).toContain(`"entity_id" = '${entityId}'`)
      for (const field of fields) {
        expect(upSql).toContain(`where rule->>'field' = '${field}'`)
      }
    }
  })

  it('widens agent_eval_case_runs.cost_minor to bigint and adds nullable currency', () => {
    const ecr = tableOf(snapshot, 'agent_eval_case_runs')
    expect(ecr.columns.cost_minor).toMatchObject({ type: 'bigint', mappedType: 'bigint', nullable: true })
    expect(ecr.columns.currency).toMatchObject({ type: 'varchar(3)', nullable: true })
    expect(indexNamesOf(ecr).has('agent_eval_case_runs_run_idx')).toBe(true)
    expect(upSql).toContain('alter table "agent_eval_case_runs" alter column "cost_minor" type bigint')
    expect(upSql).toContain('alter table "agent_eval_case_runs" add column "currency" varchar(3) null')
    expect(upSql).toContain('create index "agent_eval_case_runs_run_idx" on "agent_eval_case_runs" ("agent_run_id")')
  })

  it('adds window_key, updated_at, unique upsert constraint, and computed_at index to agent_metric_rollups', () => {
    const mr = tableOf(snapshot, 'agent_metric_rollups')
    expect(mr.columns.window_key).toMatchObject({ type: 'varchar(16)', nullable: false })
    expect(mr.columns.updated_at).toMatchObject({ type: 'timestamptz(6)', nullable: false })
    expect(indexNamesOf(mr).has('agent_metric_rollups_lookup_idx')).toBe(false)
    expect(indexNamesOf(mr).has('agent_metric_rollups_org_agent_window_uq')).toBe(true)
    expect(indexNamesOf(mr).has('agent_metric_rollups_org_computed_idx')).toBe(true)
    expect(upSql).toContain(
      'add constraint "agent_metric_rollups_org_agent_window_uq" unique ("organization_id", "agent_id", "window_key", "window_start")',
    )
    expect(upSql).toContain('create index "agent_metric_rollups_org_computed_idx" on "agent_metric_rollups" ("organization_id", "computed_at")')
  })

  it('fixes the four partial/org-scoped unique indexes', () => {
    const ar = tableOf(snapshot, 'agent_runs')
    const arUq = ar.indexes.find((idx) => idx.keyName === 'agent_runs_runtime_external_uq')
    expect(arUq?.expression).toContain('("organization_id", "runtime", "external_run_id") where "deleted_at" is null and "external_run_id" is not null')

    const aea = tableOf(snapshot, 'agent_eval_assertions')
    const aeaUq = aea.indexes.find((idx) => idx.keyName === 'agent_eval_assertions_key_uq')
    expect(aeaUq?.expression).toContain('("organization_id", "applies_to", "key") where "deleted_at" is null')

    const ara = tableOf(snapshot, 'agent_run_artifacts')
    const araUq = ara.indexes.find((idx) => idx.keyName === 'agent_run_artifacts_run_sha_uq')
    expect(araUq?.expression).toContain('("run_id", "sha256", "file_name") where "deleted_at" is null')

    const pi = tableOf(snapshot, 'process_instances')
    const piUq = pi.indexes.find((idx) => idx.keyName === 'process_instances_idempotency_uq')
    expect(piUq?.expression).toContain('where "idempotency_key" is not null and "deleted_at" is null')
  })

  it('adds high-impact indexes and removes redundant/cross-org indexes', () => {
    expect(indexNamesOf(tableOf(snapshot, 'agent_proposals')).has('agent_proposals_workflow_instance_idx')).toBe(true)
    expect(indexNamesOf(tableOf(snapshot, 'agent_proposals')).has('agent_proposals_org_source_disposition_created_idx')).toBe(true)

    const arIndexes = indexNamesOf(tableOf(snapshot, 'agent_runs'))
    expect(arIndexes.has('agent_runs_agent_def_idx')).toBe(false)
    expect(arIndexes.has('agent_runs_org_agent_source_created_idx')).toBe(true)
    expect(arIndexes.has('agent_runs_workflow_instance_idx')).toBe(true)

    expect(indexNamesOf(tableOf(snapshot, 'agent_spans')).has('agent_spans_tenant_org_kind_created_idx')).toBe(true)
    expect(indexNamesOf(tableOf(snapshot, 'agent_context_bundles')).has('agent_context_bundles_payload_ref_idx')).toBe(true)
    expect(indexNamesOf(tableOf(snapshot, 'agent_eval_cases')).has('agent_eval_cases_source_idx')).toBe(true)
    expect(indexNamesOf(tableOf(snapshot, 'agent_eval_suite_runs')).has('agent_eval_suite_runs_agent_version_idx')).toBe(true)

    const piIndexes = indexNamesOf(tableOf(snapshot, 'process_instances'))
    expect(piIndexes.has('process_instances_waiting_since_idx')).toBe(true)
    expect(piIndexes.has('process_instances_subject_fraud_idx')).toBe(true)
    expect(piIndexes.has('process_instances_subject_type_idx')).toBe(true)

    const arsIndexes = indexNamesOf(tableOf(snapshot, 'agent_run_sessions'))
    expect(arsIndexes.has('agent_run_sessions_token_idx')).toBe(false)
    expect(arsIndexes.has('agent_run_sessions_tenant_org_idx')).toBe(true)
  })

  it('indexes the org-scoped query paths of traces, agent proposals, case corrections and child runs', () => {
    const expectedExpressions: Array<[string, string, string]> = [
      [
        'agent_runs',
        'agent_runs_org_source_created_idx',
        'create index "agent_runs_org_source_created_idx" on "agent_runs" ("organization_id", "source", "created_at") where "deleted_at" is null',
      ],
      [
        'agent_runs',
        'agent_runs_parent_run_idx',
        'create index "agent_runs_parent_run_idx" on "agent_runs" ("parent_run_id", "organization_id") where "parent_run_id" is not null',
      ],
      [
        'agent_proposals',
        'agent_proposals_org_agent_source_created_idx',
        'create index "agent_proposals_org_agent_source_created_idx" on "agent_proposals" ("organization_id", "agent_id", "source", "created_at") where "deleted_at" is null',
      ],
    ]
    const metadataList = Object.values(MetadataStorage.getMetadata())
    for (const [tableName, indexName, expression] of expectedExpressions) {
      const snapshotIndex = tableOf(snapshot, tableName).indexes.find((idx) => idx.keyName === indexName)
      expect(snapshotIndex?.expression).toBe(expression)
      const entityIndex = metadataList
        .find((meta) => meta.tableName === tableName)
        ?.indexes.find((idx) => idx.name === indexName)
      expect(entityIndex?.expression).toBe(expression)
      expect(upSql).toContain(`${expression};`)
      expect(downSql).toContain(`drop index if exists "${indexName}";`)
    }

    const correctionsIndex = tableOf(snapshot, 'agent_corrections').indexes.find(
      (idx) => idx.keyName === 'agent_corrections_org_workflow_instance_idx',
    )
    expect(correctionsIndex).toMatchObject({ columnNames: ['organization_id', 'workflow_instance_id'], unique: false })
    expect(upSql).toContain(
      'create index "agent_corrections_org_workflow_instance_idx" on "agent_corrections" ("organization_id", "workflow_instance_id");',
    )
    expect(downSql).toContain('drop index if exists "agent_corrections_org_workflow_instance_idx";')
  })
})
