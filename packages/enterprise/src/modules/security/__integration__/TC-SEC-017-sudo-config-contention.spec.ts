import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager, type FlushEventArgs } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { SudoConfigUndoPayload } from '@open-mercato/enterprise/modules/security/commands/sudoConfig.shared'

type Entities = typeof import('@open-mercato/enterprise/modules/security/data/entities')
type DirectoryEntities = typeof import('@open-mercato/core/modules/directory/data/entities')
type AuditEntities = typeof import('@open-mercato/core/modules/audit_logs/data/entities')
type AuditServices = typeof import('@open-mercato/core/modules/audit_logs/services/actionLogService')
type SudoServices = typeof import('@open-mercato/enterprise/modules/security/services/SudoChallengeService')
type Commands = typeof import('@open-mercato/shared/lib/commands/command-bus')
type Scopes = typeof import('@open-mercato/shared/lib/di/request-scope')
type Snapshots = typeof import('@open-mercato/enterprise/modules/security/commands/sudoConfig.shared')

for (const mode of ['versioned', 'headerless', 'off'] as const) {
  for (const secondOperation of ['update', 'delete'] as const) {
    test(`PostgreSQL ${mode} update/${secondOperation} waits for commit and audits the replaced state`, async () => {
      const databaseUrl = process.env.DATABASE_URL?.trim()
      if (!databaseUrl) throw new Error('[internal] Managed integration DATABASE_URL is required for sudo contention coverage')
      const previousLockMode = process.env.OM_OPTIMISTIC_LOCK
      const previousEncryption = process.env.TENANT_DATA_ENCRYPTION
      process.env.OM_OPTIMISTIC_LOCK = mode === 'off' ? 'off' : 'all'
      process.env.TENANT_DATA_ENCRYPTION = 'off'
      const schema = `sudo_contention_${randomUUID().replaceAll('-', '')}`
      const firstFlushed = Promise.withResolvers<number>()
      const releaseFirst = Promise.withResolvers<void>()
      let paused = false
      let orm: MikroORM | undefined
      let writers: Promise<PromiseSettledResult<unknown>[]> | undefined
      try {
        const { SudoChallengeConfig, ChallengeMethod } = await importFromAppRuntime<Entities>(
          '@open-mercato/enterprise/modules/security/data/entities',
        )
        const { Tenant, Organization } = await importFromAppRuntime<DirectoryEntities>(
          '@open-mercato/core/modules/directory/data/entities',
        )
        const { ActionLog } = await importFromAppRuntime<AuditEntities>('@open-mercato/core/modules/audit_logs/data/entities')
        const { ActionLogService } = await importFromAppRuntime<AuditServices>('@open-mercato/core/modules/audit_logs/services/actionLogService')
        const { SudoChallengeService } = await importFromAppRuntime<SudoServices>('@open-mercato/enterprise/modules/security/services/SudoChallengeService')
        const { CommandBus } = await importFromAppRuntime<Commands>('@open-mercato/shared/lib/commands/command-bus')
        const { runWithRequestScopeContainer } = await importFromAppRuntime<Scopes>('@open-mercato/shared/lib/di/request-scope')
        const { captureSudoConfigSnapshot } = await importFromAppRuntime<Snapshots>('@open-mercato/enterprise/modules/security/commands/sudoConfig.shared')
        await importFromAppRuntime('@open-mercato/enterprise/modules/security/commands/updateSudoConfig')
        await importFromAppRuntime('@open-mercato/enterprise/modules/security/commands/deleteSudoConfig')
        const id = randomUUID()
        const tenantId = randomUUID()
        const organizationId = randomUUID()
        const actorId = randomUUID()
        const afterFlush = async ({ em, uow }: FlushEventArgs) => {
          if (paused || !uow.getChangeSets().some(({ entity }) =>
            entity instanceof SudoChallengeConfig && entity.id === id && entity.label === 'First writer')) return
          paused = true
          const [backend] = await (em as EntityManager).execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
          firstFlushed.resolve(backend.pid)
          await releaseFirst.promise
        }
        orm = await MikroORM.init({
          clientUrl: databaseUrl,
          entities: [SudoChallengeConfig, ActionLog, Tenant, Organization],
          metadataProvider: ReflectMetadataProvider,
          schema,
          subscribers: [{ afterFlush }],
          pool: { min: 0, max: 8 },
          driverOptions: { options: `-c search_path=${schema} -c statement_timeout=10000` },
        })
        await orm.schema.create()
        const database = orm
        const initialEm = database.em.fork()
        const tenant = initialEm.create(Tenant, {
          id: tenantId,
          name: 'Contention Test Tenant',
          isActive: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        const organization = initialEm.create(Organization, {
          id: organizationId,
          tenant,
          name: 'Contention Test Organization',
          logoPreserveAspectRatio: false,
          isActive: true,
          parentId: null,
          rootId: null,
          treePath: null,
          depth: 0,
          ancestorIds: [],
          childIds: [],
          descendantIds: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        const record = initialEm.create(SudoChallengeConfig, {
          id, tenantId, organizationId, configuredBy: actorId,
          targetIdentifier: 'security.admin.mfa.reset', label: 'Initial state', challengeMethod: ChallengeMethod.AUTO,
          isEnabled: true, isDeveloperDefault: false, ttlSeconds: 300, createdAt: new Date(), updatedAt: new Date(),
        })
        initialEm.persist([tenant, organization, record])
        await initialEm.flush()
        const initial = captureSudoConfigSnapshot(record)
        const expectedUpdatedAt = record.updatedAt.toISOString()
        const emitted: Array<{ event: string; state: ReturnType<typeof captureSudoConfigSnapshot> }> = []
        const context = (): CommandRuntimeContext => {
          const em = database.em.fork()
          const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
          container.register({
            em: asValue(em),
            sudoChallengeService: asValue(new SudoChallengeService(em, {} as never, {} as never, {} as never)),
            actionLogService: asValue(new ActionLogService(em)),
            rbacService: asValue({
              loadAcl: async () => ({ isSuperAdmin: false, organizations: [organizationId] }),
              resolveFeatureOrganizationAccess: async () => ({
                unrestricted: true,
                filterOrganizationIds: () => [organizationId],
              }),
            }),
            eventBus: asValue({
              emit: async (event: string) => {
                const persisted = await database.em.fork().findOneOrFail(SudoChallengeConfig, { id, tenantId, organizationId })
                emitted.push({ event, state: captureSudoConfigSnapshot(persisted) })
              },
            }),
          })
          return {
            container, auth: { sub: actorId, tenantId, orgId: organizationId },
            organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId],
          }
        }
        const run = (operation: 'update' | 'delete', label: string) => {
          const ctx = context()
          return runWithRequestScopeContainer(ctx.container, () => new CommandBus().execute(`security.sudo.config.${operation}`, {
            input: {
              id,
              ...(mode === 'headerless' ? {} : { expectedUpdatedAt }),
              ...(operation === 'update' ? { data: { label } } : {}),
            },
            ctx, skipCacheInvalidation: true,
          }))
        }
        const first = run('update', 'First writer').catch((error: unknown) => {
          firstFlushed.reject(error)
          throw error
        })
        const firstResult = Promise.allSettled([first])
        writers = firstResult
        const blockerPid = await firstFlushed.promise
        const second = run(secondOperation, 'Second writer')
        writers = Promise.allSettled([first, second])
        await expect.poll(async () => {
          const [waiter] = await database.em.getConnection().execute<Array<{ blocked: boolean }>>(
            "select exists(select 1 from pg_stat_activity where wait_event_type = 'Lock' and ? = any(pg_blocking_pids(pid)) and lower(query) like '%for update%') as blocked",
            [blockerPid],
          )
          return waiter.blocked
        }, { timeout: 5000 }).toBe(true)
        expect(emitted).toEqual([])
        expect(await database.em.fork().count(ActionLog, { tenantId, organizationId, resourceId: id })).toBe(0)
        await expect(database.em.fork().findOneOrFail(SudoChallengeConfig, { id, tenantId, organizationId }))
          .resolves.toMatchObject({ label: 'Initial state', updatedAt: new Date(expectedUpdatedAt), deletedAt: null })
        releaseFirst.resolve()
        const outcomes = await writers
        expect(outcomes[0].status).toBe('fulfilled')
        const logs = await database.em.fork().find(ActionLog, { tenantId, organizationId, resourceId: id })
        const snapshots = logs.map((log) => (log.commandPayload as { undo: SudoConfigUndoPayload }).undo)
        const firstSnapshot = snapshots.find(({ before }) => before?.label === initial.label)
        expect(firstSnapshot).toEqual({ before: initial, after: { ...initial, label: 'First writer' } })
        const current = await database.em.fork().findOneOrFail(SudoChallengeConfig, { id, tenantId, organizationId })
        if (mode === 'versioned') {
          expect(outcomes[1]).toMatchObject({ status: 'rejected', reason: {
            status: 409, body: { error: 'record_modified', code: 'optimistic_lock_conflict', expectedUpdatedAt, currentUpdatedAt: current.updatedAt.toISOString() },
          } })
          expect(logs).toHaveLength(1)
          expect(emitted.map(({ event }) => event)).toEqual(['security.sudo.config.updated'])
          expect(captureSudoConfigSnapshot(current)).toEqual(firstSnapshot?.after)
        } else {
          expect(outcomes[1].status).toBe('fulfilled')
          expect(logs).toHaveLength(2)
          const secondSnapshot = snapshots.find(({ before }) => before?.label === 'First writer')
          expect(secondSnapshot?.before).toEqual(firstSnapshot?.after)
          expect(captureSudoConfigSnapshot(current)).toMatchObject(secondOperation === 'update'
            ? { label: 'Second writer', deletedAt: null }
            : { label: 'First writer', deletedAt: expect.any(String) })
          expect(emitted.map(({ event }) => event).sort()).toEqual([
            'security.sudo.config.updated', `security.sudo.config.${secondOperation === 'update' ? 'updated' : 'deleted'}`,
          ].sort())
        }
        expect(emitted.every(({ state }) => state.label !== 'Initial state')).toBe(true)
      } finally {
        releaseFirst.resolve()
        try {
          await writers
        } finally {
          try {
            if (orm) await orm.em.getConnection().execute(`drop schema if exists "${schema}" cascade`)
          } finally {
            await orm?.close(true)
            if (previousLockMode === undefined) delete process.env.OM_OPTIMISTIC_LOCK
            else process.env.OM_OPTIMISTIC_LOCK = previousLockMode
            if (previousEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
            else process.env.TENANT_DATA_ENCRYPTION = previousEncryption
          }
        }
      }
    })
  }
}
