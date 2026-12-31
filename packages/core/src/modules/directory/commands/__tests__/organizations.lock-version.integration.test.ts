/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, commandRegistry } from '@open-mercato/shared/lib/commands'
import { createOptimisticLockGuardService } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { CustomEntity, CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { E } from '#generated/entities.ids.generated'
import '@open-mercato/core/modules/directory/commands/organizations'
import '@open-mercato/core/modules/directory/api/organizations/route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('organization optimistic-lock version', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'organization_lock_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      entities: [Tenant, Organization, CustomEntity, CustomFieldDef, CustomFieldValue],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'organization_lock_test',
      user: 'postgres',
      password,
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('changes only for the saved organization and rows whose tree data changes', async () => {
    const loadedAt = new Date('2026-01-01T00:00:00.000Z')
    const seed = orm.em.fork()
    const tenant = seed.create(Tenant, { name: 'Tenant' })
    const sales = seed.create(Organization, { tenant, name: 'Sales' })
    const support = seed.create(Organization, { tenant, name: 'Support' })
    await seed.flush()
    const tenantId = tenant.id
    for (const { id } of [sales, support]) {
      await seed.nativeUpdate(Organization, { id }, { rootId: id, treePath: id, updatedAt: loadedAt })
    }
    seed.create(CustomFieldDef, {
      entityId: E.directory.organization, tenantId, organizationId: null, key: 'marker', kind: 'text', isActive: true,
    })
    await seed.flush()

    const em = orm.em.fork()
    const log = jest.fn(async (entry: Record<string, unknown>) => ({ ...entry, id: randomUUID() }))
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(em),
      rbacService: asValue({
        loadAcl: async () => ({ isSuperAdmin: true }),
        loadAclWithEntityManager: async () => ({ isSuperAdmin: true }),
        invalidateTenantCache: async () => undefined,
      }),
      actionLogService: asValue({ log }),
    })
    container.register({ dataEngine: asValue(new DefaultDataEngine(em, container)) })
    const ctx = {
      container,
      auth: { sub: randomUUID(), tenantId, orgId: null, isSuperAdmin: true } as never,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
    const save = (input: Record<string, unknown>) =>
      new CommandBus().execute('directory.organizations.update', { input, ctx, skipCacheInvalidation: true })
    const versionOf = async (id: string) =>
      (await orm.em.fork().findOneOrFail(Organization, { id })).updatedAt.getTime()
    const guard = createOptimisticLockGuardService({ getEm: () => orm.em.fork(), envValue: 'all' })
    const saveSupportOpenedBefore = () => guard.validateMutation({
      tenantId,
      organizationId: null,
      userId: randomUUID(),
      resourceKind: 'directory.organization',
      resourceId: support.id,
      operation: 'update',
      requestMethod: 'PUT',
      requestHeaders: new Headers({ [OPTIMISTIC_LOCK_HEADER_NAME]: loadedAt.toISOString() }),
    })

    await save({ id: sales.id, name: 'Sales EU' })
    const afterRename = await versionOf(sales.id)
    expect(afterRename).toBeGreaterThan(loadedAt.getTime())
    expect(await saveSupportOpenedBefore()).toMatchObject({ ok: true })

    await save({ id: sales.id, cf_marker: 'only a custom field' })
    const afterCustomField = await versionOf(sales.id)
    expect(afterCustomField).toBeGreaterThan(afterRename)

    const handler = commandRegistry.get('directory.organizations.update')
    if (!handler?.undo) throw new Error('[internal] Organization undo is missing')
    const logEntry = await log.mock.results[1].value
    await handler.undo({ input: { id: sales.id }, ctx, logEntry } as never)
    expect(await versionOf(sales.id)).toBeGreaterThan(afterCustomField)
    expect(await saveSupportOpenedBefore()).toMatchObject({ ok: true })

    await save({ id: sales.id, parentId: support.id })
    expect(await saveSupportOpenedBefore()).toMatchObject({ ok: false, status: 409 })
  }, 30_000)
})
