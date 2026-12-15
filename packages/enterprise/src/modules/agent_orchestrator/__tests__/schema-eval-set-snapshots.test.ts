import fs from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import * as entities from '../data/entities'
import { readMigrationsSql } from './helpers/migrations'

const MODULE_ROOT = path.resolve(__dirname, '..')

type SnapshotTable = {
  name: string
  columns: Record<string, { name: string; type: string; nullable: boolean }>
  indexes: Array<{ keyName: string; columnNames: string[]; unique: boolean }>
}

function loadTable(name: string): SnapshotTable {
  const snapshot = JSON.parse(
    fs.readFileSync(path.join(MODULE_ROOT, 'migrations', '.snapshot-open-mercato.json'), 'utf8'),
  ) as { tables: SnapshotTable[] }
  const table = snapshot.tables.find((candidate) => candidate.name === name)
  if (!table) throw new Error(`Missing table ${name} in snapshot`)
  return table
}

function entityColumns(tableName: string): string[] {
  void entities
  const meta = Object.values(MetadataStorage.getMetadata()).find((candidate) => candidate.tableName === tableName)
  if (!meta) throw new Error(`Missing entity metadata for ${tableName}`)
  const toSnake = (value: string) => value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return Object.entries(meta.properties)
    .map(([key, prop]) => prop.fieldName ?? toSnake(prop.name ?? key))
    .sort()
}

describe('agent_eval_set_snapshots schema, migration and snapshot sync', () => {
  const upSql = readMigrationsSql('up')
  const downSql = readMigrationsSql('down')

  it('keeps the snapshot table aligned with the entity, unique per (org, agent, version)', () => {
    const table = loadTable('agent_eval_set_snapshots')
    expect(Object.keys(table.columns).sort()).toEqual(entityColumns('agent_eval_set_snapshots'))
    expect(table.columns.manifest).toMatchObject({ type: 'jsonb', nullable: false })
    expect(table.columns.version).toMatchObject({ type: 'varchar(100)', nullable: false })
    expect(table.indexes.find((index) => index.keyName === 'agent_eval_set_snapshots_version_uq')).toMatchObject({
      unique: true,
      columnNames: ['organization_id', 'agent_definition_id', 'version'],
    })
    expect(table.indexes.some((index) => index.keyName === 'agent_eval_set_snapshots_tenant_org_idx')).toBe(true)
    expect(upSql).toContain('create table "agent_eval_set_snapshots"')
    expect(upSql).toContain(
      'add constraint "agent_eval_set_snapshots_version_uq" unique ("organization_id", "agent_definition_id", "version")',
    )
    expect(downSql).toContain('drop table if exists "agent_eval_set_snapshots"')
  })

  it('keeps frozen case ids plain and GIN-indexed so erasure finds snapshots without decrypting', () => {
    const table = loadTable('agent_eval_set_snapshots')
    expect(table.columns.case_ids).toMatchObject({ type: 'text[]', nullable: false })
    expect(table.indexes.find((index) => index.keyName === 'agent_eval_set_snapshots_case_ids_idx')).toMatchObject({
      type: 'gin',
      columnNames: ['case_ids'],
    })
    expect(upSql).toContain('"case_ids" text[] not null')
    expect(upSql).toContain('create index "agent_eval_set_snapshots_case_ids_idx" on "agent_eval_set_snapshots" using gin ("case_ids")')
  })

  it('promotes run metadata to suite-run columns', () => {
    const table = loadTable('agent_eval_suite_runs')
    expect(Object.keys(table.columns).sort()).toEqual(entityColumns('agent_eval_suite_runs'))
    expect(table.columns.eval_set_snapshot_id).toMatchObject({ type: 'uuid', nullable: true })
    expect(table.columns.manifest_hash).toMatchObject({ type: 'varchar(100)', nullable: true })
    expect(table.columns.agent_version).toMatchObject({ type: 'varchar(50)', nullable: true })
    expect(table.columns.updated_at).toMatchObject({ type: 'timestamptz(6)', nullable: false })
    for (const column of ['call_settings', 'tool_summary', 'mock_summary']) {
      expect(table.columns[column]).toMatchObject({ type: 'jsonb', nullable: true })
    }
    const indexNames = table.indexes.map((index) => index.keyName)
    expect(indexNames).toEqual(
      expect.arrayContaining(['agent_eval_suite_runs_manifest_hash_idx', 'agent_eval_suite_runs_snapshot_idx']),
    )
  })

  it('adds updated_at as nullable, backfills it, then enforces not null', () => {
    const add = upSql.indexOf('add column "updated_at" timestamptz null')
    const backfill = upSql.indexOf('set "updated_at" = coalesce("finished_at", "started_at", "created_at")')
    const enforce = upSql.indexOf('alter table "agent_eval_suite_runs" alter column "updated_at" set not null')
    expect(add).toBeGreaterThan(-1)
    expect(backfill).toBeGreaterThan(add)
    expect(enforce).toBeGreaterThan(backfill)
  })

  it('backfills agent_version from the newest versioned agent run of the same tenant and organization', () => {
    const backfill = upSql.slice(upSql.indexOf('set "agent_version" = ('))
    expect(backfill).toContain('"case_run"."suite_run_id" = "suite"."id"')
    expect(backfill).toContain('"case_run"."tenant_id" = "suite"."tenant_id" and "case_run"."organization_id" = "suite"."organization_id"')
    expect(backfill).toContain('"run"."tenant_id" = "case_run"."tenant_id" and "run"."organization_id" = "case_run"."organization_id"')
    expect(backfill).toContain('"run"."agent_version" is not null order by "run"."created_at" desc limit 1')
    expect(upSql.indexOf('set "agent_version" = (')).toBeGreaterThan(upSql.indexOf('add column "agent_version"'))
  })

  it('backfills manifest_hash only from sha256 pins', () => {
    expect(upSql).toContain(
      `set "manifest_hash" = "eval_set_version" where "manifest_hash" is null and "eval_set_version" ~ '^sha256:[0-9a-f]{64}$'`,
    )
  })

  it('backfills existing tenant encryption maps with the new encrypted columns', () => {
    expect(upSql).toContain(`"entity_id" = 'agent_orchestrator:agent_eval_set_snapshot'`)
    expect(upSql).toContain(`where rule->>'field' = 'manifest'`)
    expect(upSql).toContain(`where rule->>'field' = 'mock_summary'`)
  })
})
