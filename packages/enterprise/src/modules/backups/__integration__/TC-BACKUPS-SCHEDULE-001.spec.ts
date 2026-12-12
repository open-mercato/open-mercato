import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { ScheduledJob, SchedulerService } from '@open-mercato/scheduler'
import { canDispatchScheduleQueueTarget, listSchedulerSafeQueueTargets } from '@open-mercato/scheduler/modules/scheduler/lib/safeQueueTargets'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { metadata as runWorker } from '@open-mercato/enterprise/modules/backups/workers/run.worker'
import { metadata as retentionWorker } from '@open-mercato/enterprise/modules/backups/workers/retention.worker'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { resolveBackupConfig } from '@open-mercato/enterprise/modules/backups/lib/config'
import { BACKUPS_DEFAULT_SCHEDULE_ID, listBackupSchedules, saveBackupSchedules } from '@open-mercato/enterprise/modules/backups/lib/scheduleService'

test('serializes competing schedule creations and rolls back a partial replacement', async () => {
  const schema = `backup_schedule_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [ScheduledJob],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema}` },
  })
  try {
    await orm.schema.create()
    const scheduler = new SchedulerService(() => orm.em.fork())
    const container = createContainer().register({
      em: asValue(orm.em.fork()),
      schedulerService: asValue(scheduler),
    })
    const config = await resolveBackupConfig({})
    const schedule = {
      id: BACKUPS_DEFAULT_SCHEDULE_ID,
      enabled: false,
      preset: 'daily',
      cron: '0 2 * * *',
      timezone: 'UTC',
      verifyAfter: false,
    } as const
    const absent = [{ id: schedule.id, updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }]
    const outcomes = await Promise.all([
      saveBackupSchedules(container, [schedule], config, absent),
      saveBackupSchedules(container, [schedule], config, absent),
    ])
    expect(outcomes.filter((result) => result.ok)).toHaveLength(1)
    expect(outcomes).toContainEqual(expect.objectContaining({ ok: false, status: 409 }))

    const existing = await listBackupSchedules(container, config)
    expect(existing.schedules).toHaveLength(1)
    const expected = existing.schedules.map(({ id, updatedAt }) => ({ id, updatedAt }))
    const register = scheduler.register.bind(scheduler)
    scheduler.register = async (registration, options) => {
      if (registration.id !== schedule.id) throw new Error('[internal] injected second schedule registration failure')
      return register(registration, options)
    }
    await expect(saveBackupSchedules(container, [
      { ...schedule, cron: '0 3 * * *' },
      { ...schedule, id: undefined, cron: '0 4 * * *' },
    ], config, expected)).rejects.toThrow('injected second schedule registration failure')
    expect(await listBackupSchedules(container, config)).toEqual(existing)
  } finally {
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})

test('backup schedules are dispatchable by their module and hidden from interactive schedulers', () => {
  const priorRegistry = Reflect.get(globalThis, '__openMercatoModulesRegistry__')
  try {
    const workers = [runWorker, retentionWorker]
    registerModules([{
      id: 'backups',
      workers: workers.map((worker) => ({
        ...worker,
        id: worker.id ?? worker.queue,
        concurrency: worker.concurrency ?? 1,
        handler: async () => {},
      })),
    }])
    const exposed = listSchedulerSafeQueueTargets().map(({ queue }) => queue)
    for (const worker of workers) {
      expect(exposed).not.toContain(worker.queue)
      expect(canDispatchScheduleQueueTarget({
        targetQueue: worker.queue,
        sourceType: 'module',
        sourceModule: 'backups',
      })).toBe(true)
    }
  } finally {
    Reflect.set(globalThis, '__openMercatoModulesRegistry__', priorRegistry)
  }
})
