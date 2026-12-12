/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import * as modulesRegistry from '@open-mercato/shared/lib/modules/registry'
import cli from '../cli'
import { DataExitRun } from '../data/entities'
import type { SubjectErasurePreviewResult } from '../lib/subjectErasurePlanner'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('data_exit subject erasure CLI operator persistence', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'data_exit_cli_test',
        POSTGRES_USER: 'data_exit_cli_test',
        POSTGRES_PASSWORD: 'data_exit_cli_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'data_exit_cli_test',
      user: 'data_exit_cli_test',
      password: 'data_exit_cli_test',
      entities: [User, DataExitRun],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('stores the confirmed tenant operator UUID and rejects missing or out-of-tenant identities', async () => {
    const previousExitCode = process.exitCode
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const subjectId = randomUUID()
    const em = orm.em.fork()
    const actor = em.create(User, { tenantId, organizationId, email: 'requester@example.test' })
    const reviewer = em.create(User, { tenantId, organizationId, email: 'reviewer@example.test' })
    const outsider = em.create(User, { tenantId: randomUUID(), email: 'outsider@example.test' })
    await em.persist([actor, reviewer, outsider]).flush()

    const container = createContainer()
    container.register({
      em: asValue(em),
      moduleConfigService: asValue({ getRecord: async () => ({ value: true }) }),
      fixturePrivacyHandler: asValue({
        eraseSubject: async () => ({
          deleted: 0,
          anonymized: 1,
          touched: [{ entityType: 'auth:user', recordId: subjectId, organizationId }],
          retained: [],
          filesToDelete: [],
        }),
      }),
    })
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue(
      container as unknown as Awaited<ReturnType<typeof containerModule.createRequestContainer>>,
    )
    jest.spyOn(modulesRegistry, 'getModules').mockReturnValue([{
      id: 'auth',
      privacy: {
        dataClasses: [{
          id: 'auth.users',
          subjectKinds: ['auth:user'],
          tables: ['users'],
          handler: 'fixturePrivacyHandler',
          eraseMode: 'anonymize',
          erasePhase: 'root',
          capabilities: ['erase'],
        }],
      },
    }])
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const command = cli.find((entry) => entry.command === 'subject-erase')!
    const scope = ['--tenant', tenantId, '--organization', organizationId]
    const previewArgs = [...scope, '--mode', 'anonymize', '--subject', `auth:user:${subjectId}`]

    try {
      process.exitCode = undefined
      await command.run([...previewArgs, '--actor', actor.id])
      expect(error).not.toHaveBeenCalled()
      const preview = JSON.parse(String(log.mock.lastCall?.[0])) as SubjectErasurePreviewResult
      expect(preview.canApply).toBe(true)
      const applyArgs = [...previewArgs, '--apply', '--plan-hash', preview.planHash, '--confirm', preview.confirmationPhrase]

      await command.run(applyArgs)
      expect(process.exitCode).toBe(1)
      process.exitCode = undefined
      await command.run([...applyArgs, '--actor', outsider.id])
      expect(process.exitCode).toBe(1)
      expect(await em.count(DataExitRun, { tenantId })).toBe(0)

      process.exitCode = undefined
      await command.run([...applyArgs, '--actor', actor.id])
      expect(process.exitCode).toBeUndefined()
      const run = await orm.em.fork().findOneOrFail(DataExitRun, { tenantId })
      expect(run).toMatchObject({ organizationId, requestedByUserId: actor.id, status: 'pending_approval' })

      await command.run([...scope, '--reject', run.id, '--actor', reviewer.id])
      expect(process.exitCode).toBeUndefined()
      const rejected = await orm.em.fork().findOneOrFail(DataExitRun, { id: run.id })
      expect(rejected).toMatchObject({ rejectedByUserId: reviewer.id, status: 'cancelled' })
    } finally {
      process.exitCode = previousExitCode
      jest.restoreAllMocks()
      await container.dispose()
    }
  })
})
