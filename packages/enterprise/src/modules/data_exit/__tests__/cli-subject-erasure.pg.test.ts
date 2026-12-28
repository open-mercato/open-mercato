/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import * as containerModule from '@open-mercato/shared/lib/di/container'
import * as modulesRegistry from '@open-mercato/shared/lib/modules/registry'
import cli from '../cli'
import { DataExitPart, DataExitRun, DataExitRunItem } from '../data/entities'
import dataExitPrivacy from '../privacy'
import * as runHooks from '../lib/runHooks'
import * as runService from '../lib/runService'
import * as runWorker from '../lib/runWorker'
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
      entities: [User, DataExitRun, DataExitRunItem, DataExitPart],
    })
    await orm.schema.create()
    await orm.em.execute('create table organizations (id uuid primary key, tenant_id uuid not null, deleted_at timestamptz)')
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('preserves direct subject exports and refuses confirmed apply without an actor before creating a run', async () => {
    const previousExitCode = process.exitCode
    const tenantId = randomUUID()
    const subjectId = randomUUID()
    const em = orm.em.fork()
    const container = createContainer()
    container.register({ em: asValue(em) })
    jest.spyOn(containerModule, 'createRequestContainer').mockResolvedValue(
      container as unknown as Awaited<ReturnType<typeof containerModule.createRequestContainer>>,
    )
    jest.spyOn(runHooks, 'createRunLifecycleHooks').mockReturnValue(
      {} as ReturnType<typeof runHooks.createRunLifecycleHooks>,
    )
    jest.spyOn(runService, 'createRunWorkerDeps').mockReturnValue(
      {} as ReturnType<typeof runService.createRunWorkerDeps>,
    )
    const processRun = jest.spyOn(runWorker, 'processDataExitRun').mockResolvedValue({ outcome: 'completed' })
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const command = cli.find((entry) => entry.command === 'subject-export')!
    const argv = ['--tenant', tenantId, '--subject', `auth:user:${subjectId}`]
    const requireActor = process.env.OM_DATA_EXIT_CLI_REQUIRE_ACTOR
    delete process.env.OM_DATA_EXIT_CLI_REQUIRE_ACTOR

    try {
      process.exitCode = undefined
      await command.run([...argv, '--apply', '--plan-hash', 'confirmed-plan'])
      expect(process.exitCode).toBe(1)
      expect(await em.count(DataExitRun, { tenantId })).toBe(0)

      process.exitCode = undefined
      await command.run(argv)
      expect(process.exitCode).toBeUndefined()
      const run = await orm.em.fork().findOneOrFail(DataExitRun, { tenantId })
      expect(run).toMatchObject({
        kind: 'subject',
        requestedByUserId: null,
        subjectRequest: { subjects: [{ kind: 'auth:user', id: subjectId }] },
      })
      expect(processRun).toHaveBeenCalledWith(run.id, expect.anything())
    } finally {
      if (requireActor === undefined) delete process.env.OM_DATA_EXIT_CLI_REQUIRE_ACTOR
      else process.env.OM_DATA_EXIT_CLI_REQUIRE_ACTOR = requireActor
      process.exitCode = previousExitCode
      jest.restoreAllMocks()
      await container.dispose()
    }
  })

  it('stores the confirmed tenant operator UUID and rejects missing or out-of-tenant identities', async () => {
    const previousExitCode = process.exitCode
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const subjectId = randomUUID()
    await orm.em.execute('insert into organizations (id, tenant_id) values (?, ?)', [organizationId, tenantId])
    const em = orm.em.fork()
    const actor = em.create(User, { tenantId, organizationId, email: 'requester@example.test' })
    const reviewer = em.create(User, { tenantId, organizationId, email: 'reviewer@example.test' })
    const outsider = em.create(User, { tenantId: randomUUID(), email: 'outsider@example.test' })
    await em.persist([actor, reviewer, outsider]).flush()

    const container = createContainer()
    container.register({
      em: asValue(em),
      rbacService: asValue({
        loadAcl: async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }),
        resolveFeatureOrganizationAccess: async () => ({
          unrestricted: true,
          filterOrganizationIds: (organizations: Array<{ id: string }>) => organizations.map(({ id }) => id),
        }),
      }),
      moduleConfigService: asValue({ getRecord: async () => ({ value: true }) }),
      dataExitPrivacyHandler: asValue({
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({
          deleted: 0,
          anonymized: 0,
          touched: [],
          retained: [],
          filesToDelete: [],
        }),
      }),
      fixturePrivacyHandler: asValue({
        findSubjects: async (_scope: unknown, lookup: { emails?: string[] }) =>
          lookup.emails?.includes('matching-root@example.test') ? [{ kind: 'auth:user', id: subjectId }] : [],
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
    jest.spyOn(modulesRegistry, 'getModules').mockReturnValue([
      {
        id: 'auth',
        privacy: {
          dataClasses: [{
            id: 'auth.users',
            subjectKinds: ['auth:user'],
            tables: ['users'],
            handler: 'fixturePrivacyHandler',
            eraseMode: 'anonymize',
            erasePhase: 'root',
            identifierKinds: ['email'],
            capabilities: ['erase'],
          }],
        },
      },
      {
        id: 'data_exit',
        privacy: dataExitPrivacy,
      },
    ])
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    const command = cli.find((entry) => entry.command === 'subject-erase')!
    const scope = ['--tenant', tenantId, '--organization', organizationId]
    const previewArgs = [...scope, '--mode', 'anonymize', '--subject', `auth:user:${subjectId}`]

    try {
      process.exitCode = undefined
      for (const [email, canApply] of [['matching-root@example.test', false], ['guest@example.test', true]] as const) {
        process.exitCode = undefined
        await command.run([...scope, '--mode', 'anonymize', '--identifier', `email:${email}`, '--actor', actor.id])
        const identifierPreview = JSON.parse(String(log.mock.lastCall?.[0])) as SubjectErasurePreviewResult
        expect(identifierPreview.canApply).toBe(canApply)
        expect(process.exitCode).toBe(canApply ? undefined : 1)
      }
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
