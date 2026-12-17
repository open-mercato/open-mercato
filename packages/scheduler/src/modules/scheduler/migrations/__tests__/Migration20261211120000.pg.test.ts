import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import type { Migration } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import { ScheduledJob } from '../../data/entities'
import { Migration20260123000000 } from '../Migration20260123104444'
import { Migration20260126100000 } from '../Migration20260126100000'
import { Migration20260126143000 } from '../Migration20260126143000'
import { Migration20261211120000 } from '../Migration20261211120000'

const postgresUrl = process.env.OM_SCHEDULER_PG_URL
const describeWithPostgres = postgresUrl ? describe : describe.skip

type OperationalIndex = { name: string; unique: boolean; columns: string[] }

describeWithPostgres('scheduler trigger migration on real PostgreSQL', () => {
  it('upgrades existing schedules and rolls back a quiesced topology without altering schedule data', async () => {
    const orm = await MikroORM.init({
      clientUrl: postgresUrl,
      metadataProvider: ReflectMetadataProvider,
      entities: [ScheduledJob],
      pool: { min: 0, max: 1 },
    })
    const schema = `scheduler_migration_${randomUUID().replace(/-/g, '')}`

    try {
      await orm.em.fork().transactional(async (em) => {
        await em.execute(`create schema "${schema}"`)
        await em.execute(`set local search_path to "${schema}"`)
        const driver = em.getDriver()
        const migrate = async (migration: Migration, direction: 'up' | 'down') => {
          await migration[direction]()
          for (const statement of migration.getQueries()) {
            await em.execute(statement)
          }
        }
        await migrate(new Migration20260123000000(driver, orm.config), 'up')
        await migrate(new Migration20260126100000(driver, orm.config), 'up')
        await migrate(new Migration20260126143000(driver, orm.config), 'up')

        const scheduleId = randomUUID()
        await em.execute(
          `insert into scheduled_jobs
             (id, tenant_id, organization_id, name, schedule_type, schedule_value, timezone,
              target_type, target_queue, target_payload, next_run_at, updated_at)
           values
             (?, ?, ?, 'Existing schedule', 'interval', '15m', 'Europe/Warsaw',
              'queue', 'safe-queue', '{"preserve":true}', '2026-12-11T12:15:00Z', '2026-12-11T12:00:00Z')`,
          [scheduleId, randomUUID(), randomUUID()],
        )

        const readScheduleData = () => em.execute(
          "select to_jsonb(schedule) - 'trigger_revision' as data from scheduled_jobs schedule order by id",
        )
        const schedulesBefore = await readScheduleData()

        await migrate(new Migration20261211120000(driver, orm.config), 'up')
        expect(await readScheduleData()).toEqual(schedulesBefore)
        expect(await em.execute('select trigger_revision from scheduled_jobs')).toEqual([{ trigger_revision: 1 }])
        expect(await em.execute(
          `select is_nullable, column_default
             from information_schema.columns
            where table_schema = current_schema() and table_name = 'scheduled_jobs' and column_name = 'trigger_revision'`,
        )).toEqual([{ is_nullable: 'NO', column_default: '1' }])

        const indexes = await em.execute<OperationalIndex[]>(
          `select index_class.relname as name, idx.indisunique as "unique",
                  array(select pg_get_indexdef(idx.indexrelid, key_position, true)
                          from generate_series(1, idx.indnkeyatts) as key_position
                         order by key_position) as columns
             from pg_index idx
             join pg_class index_class on index_class.oid = idx.indexrelid
             join pg_class table_class on table_class.oid = idx.indrelid
             join pg_namespace index_schema on index_schema.oid = index_class.relnamespace
            where index_schema.nspname = current_schema() and not idx.indisprimary
              and table_class.relname in ('scheduled_job_occurrences', 'scheduler_trigger_heartbeats')
            order by index_class.relname`,
        )
        expect(indexes).toEqual([
          { name: 'scheduled_job_occurrences_dedupe_uniq', unique: true, columns: ['scheduled_job_id', 'trigger_revision', 'scheduled_at'] },
          { name: 'scheduled_job_occurrences_delivery_idx', unique: false, columns: ['delivery_state', 'next_retry_at', 'lease_expires_at'] },
          { name: 'scheduled_job_occurrences_execution_idx', unique: false, columns: ['execution_state', 'claimed_at'] },
          { name: 'scheduled_job_occurrences_scope_idx', unique: false, columns: ['tenant_id', 'organization_id'] },
          { name: 'scheduled_job_occurrences_settled_idx', unique: false, columns: ['settled_at'] },
          { name: 'scheduler_trigger_heartbeats_instance_uniq', unique: true, columns: ['deployment_id', 'provider_id', 'process_instance_id'] },
          { name: 'scheduler_trigger_heartbeats_lookup_idx', unique: false, columns: ['deployment_id', 'provider_id', 'last_seen_at'] },
        ])

        await em.execute(
          `insert into scheduled_job_occurrences
             (scheduled_job_id, tenant_id, organization_id, scheduled_at, delivery_state, execution_state, settled_at)
           select id, tenant_id, organization_id, next_run_at, 'accepted', 'completed', next_run_at
             from scheduled_jobs where id = ?`,
          [scheduleId],
        )
        await em.execute(
          `insert into scheduler_trigger_heartbeats (deployment_id, provider_id, process_instance_id, last_seen_at)
           values ('test-deployment', 'postgres', 'stopped-controller', '2026-12-11T12:15:00Z')`,
        )
        expect(await em.execute(
          `select count(*)::int as in_flight from scheduled_job_occurrences
            where delivery_state = 'pending' or execution_state in ('pending', 'claimed')`,
        )).toEqual([{ in_flight: 0 }])

        await migrate(new Migration20261211120000(driver, orm.config), 'down')
        expect(await readScheduleData()).toEqual(schedulesBefore)
        expect(await em.execute(
          `select table_name from information_schema.tables
            where table_schema = current_schema()
              and table_name in ('scheduled_job_occurrences', 'scheduler_trigger_heartbeats')`,
        )).toEqual([])
        expect(await em.execute(
          `select column_name from information_schema.columns
            where table_schema = current_schema() and table_name = 'scheduled_jobs' and column_name = 'trigger_revision'`,
        )).toEqual([])
        await em.execute(`drop schema "${schema}" cascade`)
      })
    } finally {
      await orm.close(true)
    }
  }, 30_000)
})
