import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { resolveIntegrationDatabaseUrl } from '@open-mercato/core/helpers/integration/dbFixtures'
import { BackupRun } from '@open-mercato/enterprise/modules/backups/data/entities'
import { executeBackupRun } from '@open-mercato/enterprise/modules/backups/lib/runService'

test('PostgreSQL serializes duplicate claims and leaves terminal deliveries untouched', async () => {
  const schema = `backup_claim_${randomUUID().replaceAll('-', '')}`
  const orm = await MikroORM.init({
    clientUrl: resolveIntegrationDatabaseUrl(),
    entities: [BackupRun],
    metadataProvider: ReflectMetadataProvider,
    schema,
    driverOptions: { options: `-c search_path=${schema}` },
  })
  try {
    await orm.schema.create()
    const seeding = orm.em.fork()
    const pending = seeding.create(BackupRun, { status: 'pending', trigger: 'manual' })
    seeding.persist(pending)
    await seeding.flush()

    const executeDelivery = () =>
      executeBackupRun(
        createContainer().register('em', asValue(orm.em.fork())),
        { runId: pending.id },
        { env: {} },
      )

    const outcomes = await Promise.all([executeDelivery(), executeDelivery()])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['failed', 'skipped'])

    for (const status of ['completed', 'deleted'] as const) {
      const fixtureManager = orm.em.fork()
      const fixture = await fixtureManager.findOneOrFail(BackupRun, pending.id)
      fixture.status = status
      fixture.engineBackupId = randomUUID()
      fixture.storagePrefix = fixture.engineBackupId
      await fixtureManager.flush()

      expect(await executeDelivery()).toEqual({ runId: pending.id, status: 'skipped' })
      const stored = await orm.em.fork().findOneOrFail(BackupRun, pending.id)
      expect(stored).toMatchObject({
        status,
        engineBackupId: fixture.engineBackupId,
        storagePrefix: fixture.storagePrefix,
      })
    }
  } finally {
    try {
      await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  }
})
