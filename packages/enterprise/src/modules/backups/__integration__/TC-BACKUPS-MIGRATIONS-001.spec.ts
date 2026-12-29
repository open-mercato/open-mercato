import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import type { Migration } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import { Migration20261207155000_backups } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261207155000_backups'
import { Migration20261208110000_backup_recovery_workspace } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261208110000_backup_recovery_workspace'
import { Migration20261208140000_backup_attempt_ownership } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261208140000_backup_attempt_ownership'
import { Migration20261208142000_backup_execution_attempt } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261208142000_backup_execution_attempt'
import { Migration20261208141000_backup_deletion_claim } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261208141000_backup_deletion_claim'
import { Migration20261208143000_backup_storage_target } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261208143000_backup_storage_target'
import { Migration20261208160000_backup_storage_provider } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261208160000_backup_storage_provider'
import { Migration20261209120000_backup_storage_destination } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261209120000_backup_storage_destination'
import { Migration20261215001104 } from '@open-mercato/enterprise/modules/backups/migrations/Migration20261215001104_backup_execution_context'

test('backup ledger migrations preserve existing data until the table migration is rolled back', async () => {
  const schema = `backup_migrate_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [BackupRun],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema}` },
  })
  const driver = orm.em.getDriver()
  const connection = orm.em.getConnection()
  const initial = new Migration20261207155000_backups(driver, orm.config)
  const recovery = new Migration20261208110000_backup_recovery_workspace(driver, orm.config)
  const execution = new Migration20261208142000_backup_execution_attempt(driver, orm.config)
  const ownership = new Migration20261208140000_backup_attempt_ownership(driver, orm.config)
  const deletion = new Migration20261208141000_backup_deletion_claim(driver, orm.config)
  const target = new Migration20261208143000_backup_storage_target(driver, orm.config)
  const provider = new Migration20261208160000_backup_storage_provider(driver, orm.config)
  const destination = new Migration20261209120000_backup_storage_destination(driver, orm.config)
  const context = new Migration20261215001104(driver, orm.config)
  const apply = async (migration: Migration, direction: 'up' | 'down') => {
    migration.reset()
    await migration[direction]()
    await connection.transactional(async (transaction) => {
      for (const statement of migration.getQueries()) {
        if (typeof statement !== 'string') throw new Error('[internal] Expected a SQL migration query')
        await connection.execute(statement, [], 'all', transaction)
      }
    })
  }
  const insertRun = async () => {
    const [row] = await connection.execute<{ id: string }[]>(
      `insert into backup_runs ("status", "trigger", "created_at", "updated_at")
       values ('pending', 'manual', now(), now()) returning id`,
    )
    return row.id
  }
  const columns = () => connection.execute<{ column_name: string; data_type: string; is_nullable: string }[]>(
    `select column_name, data_type, is_nullable from information_schema.columns
     where table_schema = current_schema() and table_name = 'backup_runs' order by ordinal_position`,
  )
  const indexes = () => connection.execute<{ indexname: string }[]>(
    `select indexname from pg_indexes where schemaname = current_schema() and tablename = 'backup_runs'`,
  )
  try {
    await connection.execute(`create schema "${schema}"`)
    await apply(initial, 'up')
    const ledgerId = await insertRun()
    const assertLegacyRow = async () => {
      const [row] = await connection.execute(`select id, resumable, verify_status from backup_runs where id = ?`, [ledgerId])
      expect(row).toEqual({ id: ledgerId, resumable: false, verify_status: 'none' })
      expect(await indexes()).toEqual(expect.arrayContaining([
        { indexname: 'backup_runs_pkey' },
        { indexname: 'backup_runs_status_created_idx' },
        { indexname: 'backup_runs_retention_completed_idx' },
      ]))
    }
    await assertLegacyRow()

    await apply(recovery, 'up')
    await assertLegacyRow()
    expect(await columns()).toContainEqual({ column_name: 'recovery_workspace', data_type: 'jsonb', is_nullable: 'YES' })
    expect(await connection.execute(`select recovery_workspace from backup_runs where id = ?`, [ledgerId]))
      .toEqual([{ recovery_workspace: null }])

    await apply(ownership, 'up')
    expect(await columns()).toEqual(expect.arrayContaining([
      { column_name: 'schedule_delivery_key', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'verify_attempt_id', data_type: 'uuid', is_nullable: 'YES' },
      { column_name: 'verify_started_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
      { column_name: 'verify_heartbeat_at', data_type: 'timestamp with time zone', is_nullable: 'YES' },
    ]))
    const anotherRun = await insertRun()
    await connection.execute(`update backup_runs set schedule_delivery_key = 'same-firing' where id = ?`, [ledgerId])
    await expect(connection.execute(`update backup_runs set schedule_delivery_key = 'same-firing' where id = ?`, [anotherRun]))
      .rejects.toThrow('backup_runs_schedule_delivery_key_unique')

    await apply(deletion, 'up')
    expect(await columns()).toContainEqual({ column_name: 'deletion_claim', data_type: 'jsonb', is_nullable: 'YES' })
    await apply(execution, 'up')
    expect(await columns()).toContainEqual({ column_name: 'run_attempt_id', data_type: 'uuid', is_nullable: 'YES' })
    await assertLegacyRow()
    await apply(target, 'up')
    expect(await columns()).toContainEqual({ column_name: 'storage_target_fingerprint', data_type: 'text', is_nullable: 'YES' })
    expect(await connection.execute(
      'select storage_target_fingerprint from backup_runs where id in (?, ?)', [ledgerId, anotherRun],
    )).toEqual([{ storage_target_fingerprint: null }, { storage_target_fingerprint: null }])
    await connection.execute('update backup_runs set storage_target_fingerprint = ? where id = ?', ['fixture', anotherRun])
    await apply(provider, 'up')
    expect(await columns()).toContainEqual({ column_name: 'storage_provider_id', data_type: 'text', is_nullable: 'YES' })
    await apply(destination, 'up')
    expect(await columns()).toEqual(expect.arrayContaining([
      { column_name: 'storage_destination_id', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'enqueue_sequence', data_type: 'bigint', is_nullable: 'YES' },
    ]))
    expect(await indexes()).toEqual(expect.arrayContaining([
      { indexname: 'backup_runs_destination_status_finished_idx' },
      { indexname: 'backup_runs_pending_enqueue_seq_idx' },
    ]))
    await connection.execute(
      `update backup_runs set storage_destination_id = 'local-disk', enqueue_sequence = nextval('backup_runs_enqueue_sequence_seq') where id = ?`,
      [anotherRun],
    )
    const [destRow] = await connection.execute<{ storage_destination_id: string; enqueue_sequence: string }[]>(
      'select storage_destination_id, enqueue_sequence::text as enqueue_sequence from backup_runs where id = ?',
      [anotherRun],
    )
    expect(destRow).toEqual({ storage_destination_id: 'local-disk', enqueue_sequence: '1' })
    const previousColumns = await columns()
    const ledgerRows = () => connection.execute<Record<string, unknown>[]>('select * from backup_runs order by id')
    const previousRows = await ledgerRows()
    await apply(context, 'up')
    expect(await columns()).toContainEqual({ column_name: 'execution_context', data_type: 'jsonb', is_nullable: 'YES' })
    expect(await ledgerRows()).toEqual(previousRows.map((row) => ({ ...row, execution_context: null })))

    const executionContext = { tenantId: randomUUID(), verifyAfter: true }
    await connection.execute('update backup_runs set execution_context = ? where id = ?', [JSON.stringify(executionContext), anotherRun])
    expect(await connection.execute('select execution_context from backup_runs where id = ?', [anotherRun]))
      .toEqual([{ execution_context: executionContext }])

    await apply(context, 'down')
    expect(await columns()).toEqual(previousColumns)
    expect(await ledgerRows()).toEqual(previousRows)
    await apply(destination, 'down')
    expect((await columns()).some((column) => column.column_name === 'storage_destination_id' || column.column_name === 'enqueue_sequence')).toBe(false)
    expect(await indexes()).not.toContainEqual({ indexname: 'backup_runs_destination_status_finished_idx' })
    expect(await indexes()).not.toContainEqual({ indexname: 'backup_runs_pending_enqueue_seq_idx' })
    await apply(provider, 'down')
    expect((await columns()).some((column) => column.column_name === 'storage_provider_id')).toBe(false)
    await apply(target, 'down')
    expect((await columns()).some((column) => column.column_name === 'storage_target_fingerprint')).toBe(false)
    expect(await connection.execute('select id from backup_runs where id in (?, ?)', [ledgerId, anotherRun]))
      .toEqual(expect.arrayContaining([{ id: ledgerId }, { id: anotherRun }]))
    await assertLegacyRow()
    await apply(execution, 'down')
    expect((await columns()).some((column) => column.column_name === 'run_attempt_id')).toBe(false)
    await apply(deletion, 'down')
    expect((await columns()).some((column) => column.column_name === 'deletion_claim')).toBe(false)

    await apply(ownership, 'down')
    const ownershipColumns = ['schedule_delivery_key', 'verify_attempt_id', 'verify_started_at', 'verify_heartbeat_at']
    expect((await columns()).some((column) => ownershipColumns.includes(column.column_name))).toBe(false)
    expect(await indexes()).not.toContainEqual({ indexname: 'backup_runs_schedule_delivery_key_unique' })

    await apply(recovery, 'down')
    expect((await columns()).some((column) => column.column_name === 'recovery_workspace')).toBe(false)
    await assertLegacyRow()
    await apply(initial, 'down')
    expect(await columns()).toEqual([])
    expect(await indexes()).toEqual([])
  } finally {
    try {
      await connection.execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
