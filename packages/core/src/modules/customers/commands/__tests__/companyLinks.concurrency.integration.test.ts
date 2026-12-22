/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import * as customerEntities from '../../data/entities'
import {
  CustomerCompanyLink,
  CustomerCompanyLinkType,
  CustomerEntity,
  type CustomerCompanyLinkDependencyType,
} from '../../data/entities'
import { MAX_COMPANY_LINKS, loadCompanyLinksView } from '../../lib/companyLinks'
import { CustomEntity, CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import '../companies'
import '../companyLinks'
import '../companyLinkTypes'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
  emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>
type Scope = { tenantId: string; organizationId: string }
type LoggedEntry = CommandUndoLogEntry & { undoToken: string }

describeWithPostgres('company relationship commands on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'company_links', POSTGRES_USER: 'company_links', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'company_links',
      user: 'company_links',
      password,
      entities: [...Object.values(customerEntities), Organization, Tenant, CustomEntity, CustomFieldDef, CustomFieldValue],
      pool: { min: 0, max: 8 },
      colors: false,
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  function newScope(): Scope {
    return { tenantId: randomUUID(), organizationId: randomUUID() }
  }

  async function addCompanies(scope: Scope, count: number): Promise<string[]> {
    const ids = Array.from({ length: count }, () => randomUUID())
    await orm.em.fork().insertMany(
      CustomerEntity,
      ids.map((id) => ({ ...scope, id, kind: 'company' as const, displayName: id, isActive: true, createdAt: new Date(), updatedAt: new Date() })),
      { batchSize: 500 },
    )
    return ids
  }

  async function addType(scope: Scope, name: string, dependencyType: CustomerCompanyLinkDependencyType): Promise<CustomerCompanyLinkType> {
    const em = orm.em.fork()
    const directional = dependencyType === 'parent_child'
    const type = em.create(CustomerCompanyLinkType, {
      ...scope,
      id: randomUUID(),
      name,
      normalizedName: name.toLowerCase(),
      dependencyType,
      parentLabel: directional ? 'Franchisor' : null,
      childLabel: directional ? 'Franchisee' : null,
    })
    await em.flush()
    return type
  }

  function createSession(scope: Scope) {
    const logs = new Map<string, LoggedEntry>()
    const services: Record<string, unknown> = {
      dataEngine: {},
      tenantEncryptionService: undefined,
      actionLogService: {
        log: async (metadata: Record<string, unknown>) => {
          const entry = JSON.parse(JSON.stringify({ ...metadata, id: randomUUID() })) as LoggedEntry
          logs.set(entry.undoToken, entry)
          return entry
        },
        findByUndoToken: async (token: string) => logs.get(token) ?? null,
        claimForUndo: async () => true,
        claimForRedo: async () => true,
        markUndone: async () => undefined,
        releaseUndoClaim: async () => undefined,
        releaseRedoClaim: async () => true,
      },
    }
    const ctx = {
      auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId, roles: [] },
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
      container: {
        resolve: (name: string) => {
          if (name === 'em') return orm.em.fork()
          if (name in services) return services[name]
          throw Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
        },
      },
    } as unknown as CommandRuntimeContext
    const bus = new CommandBus()
    return {
      run: (id: string, input: Record<string, unknown>) => bus.execute(id, { input: { ...scope, ...input }, ctx }),
      undo: (entry: LoggedEntry) => bus.undo(entry.undoToken, ctx),
      redo: (id: string, input: Record<string, unknown>, entry: LoggedEntry) =>
        bus.execute(id, { input: { ...scope, ...input }, ctx, redoLogEntry: entry }),
    }
  }

  async function waitForBlocked(blockerPid: number, expected: number): Promise<void> {
    const observer = orm.em.fork()
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const rows = await observer.execute<Array<{ waiting: number }>>(
        `with recursive blocked(pid) as (
           select pid from pg_stat_activity where ? = any(pg_blocking_pids(pid))
           union
           select activity.pid from pg_stat_activity activity join blocked on blocked.pid = any(pg_blocking_pids(activity.pid))
         ) select count(*)::int as waiting from blocked`,
        [blockerPid],
      )
      if (rows[0].waiting >= expected) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`[internal] Expected ${expected} blocked sessions`)
  }

  async function whileLocked(
    table: 'customer_entities' | 'customer_company_link_types',
    rowId: string,
    start: () => Array<Promise<unknown>>,
    beforeCommit: (blocker: EntityManager) => Promise<void> = async () => undefined,
  ): Promise<PromiseSettledResult<unknown>[]> {
    const blocker = orm.em.fork()
    let settled: Promise<PromiseSettledResult<unknown>[]> | undefined
    await blocker.begin()
    try {
      await blocker.execute(`select id from ${table} where id = ? for update`, [rowId])
      const [{ pid }] = await blocker.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      const pending = start()
      settled = Promise.allSettled(pending)
      await waitForBlocked(pid, pending.length)
      await beforeCommit(blocker)
      await blocker.commit()
      return await settled
    } finally {
      if (blocker.isInTransaction()) await blocker.rollback()
      await settled
    }
  }

  it('gives the last free slot of a company to exactly one of two creates with different types', async () => {
    const scope = newScope()
    const [first, second] = [await addType(scope, 'Partner', 'equal'), await addType(scope, 'Supplier', 'equal')]
    const [subject, ...others] = await addCompanies(scope, MAX_COMPANY_LINKS + 2)
    const linked = others.slice(0, MAX_COMPANY_LINKS - 1)
    await orm.em.fork().insertMany(
      CustomerCompanyLink,
      linked.map((companyId) => {
        const [source, target] = [subject, companyId].sort()
        return {
          ...scope, id: randomUUID(), linkTypeId: first.id, dependencyType: 'equal' as const,
          sourceCompanyEntityId: source, targetCompanyEntityId: target, createdAt: new Date(), updatedAt: new Date(),
        }
      }),
      { batchSize: 500 },
    )
    const activeLinks = () => orm.em.fork().count(CustomerCompanyLink, {
      ...scope, deletedAt: null, $or: [{ sourceCompanyEntityId: subject }, { targetCompanyEntityId: subject }],
    })
    expect(await activeLinks()).toBe(MAX_COMPANY_LINKS - 1)

    const [firstTarget, secondTarget] = others.slice(MAX_COMPANY_LINKS - 1)
    const results = await whileLocked('customer_entities', subject, () => [
      createSession(scope).run('customers.company_links.create', { linkTypeId: first.id, sourceCompanyId: subject, targetCompanyId: firstTarget }),
      createSession(scope).run('customers.company_links.create', { linkTypeId: second.id, sourceCompanyId: subject, targetCompanyId: secondTarget }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(rejected?.reason).toMatchObject({ status: 409, body: { code: 'company_link_cardinality_limit' } })
    expect(await activeLinks()).toBe(MAX_COMPANY_LINKS)
  }, 60_000)

  it('lets a company write refer to the other company while a relationship between them waits', async () => {
    const scope = newScope()
    const type = await addType(scope, 'Partner', 'equal')
    const [lower, higher] = (await addCompanies(scope, 2)).sort()
    const [result] = await whileLocked(
      'customer_entities',
      higher,
      () => [createSession(scope).run('customers.company_links.create', { linkTypeId: type.id, sourceCompanyId: lower, targetCompanyId: higher })],
      async (blocker) => {
        await blocker.execute('select id from customer_entities where id = ? for key share', [lower])
      },
    )
    expect(result.status).toBe('fulfilled')
  }, 30_000)

  it('stores no relationship when the chosen peer type becomes directional while the create waits', async () => {
    const scope = newScope()
    const type = await addType(scope, 'Partner', 'equal')
    const [source, target] = await addCompanies(scope, 2)
    const [result] = await whileLocked(
      'customer_company_link_types',
      type.id,
      () => [
        createSession(scope).run('customers.company_links.create', {
          linkTypeId: type.id, linkTypeUpdatedAt: type.updatedAt.toISOString(), sourceCompanyId: source, targetCompanyId: target,
        }),
      ],
      async (blocker) => {
        await blocker.execute(
          `update customer_company_link_types set dependency_type = 'parent_child', parent_label = 'Franchisor', child_label = 'Franchisee',
             updated_at = updated_at + interval '1 second' where id = ?`,
          [type.id],
        )
      },
    )
    expect(result).toMatchObject({ status: 'rejected', reason: { status: 409, body: { code: 'company_link_type_changed' } } })
    expect(await orm.em.fork().count(CustomerCompanyLink, scope)).toBe(0)
  }, 30_000)

  it('refuses the second of two creates that would make each company the parent of the other', async () => {
    const scope = newScope()
    const type = await addType(scope, 'Franchise', 'parent_child')
    const [left, right] = await addCompanies(scope, 2)
    const results = await whileLocked('customer_company_link_types', type.id, () => [
      createSession(scope).run('customers.company_links.create', { linkTypeId: type.id, sourceCompanyId: left, targetCompanyId: right }),
      createSession(scope).run('customers.company_links.create', { linkTypeId: type.id, sourceCompanyId: right, targetCompanyId: left }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(rejected?.reason).toMatchObject({ status: 409, body: { code: 'company_link_cycle' } })
    expect(await orm.em.fork().count(CustomerCompanyLink, { ...scope, deletedAt: null })).toBe(1)
  }, 30_000)

  it('lets either a company delete or a relationship create win, never both', async () => {
    const scope = newScope()
    const type = await addType(scope, 'Partner', 'equal')
    const [source, target] = await addCompanies(scope, 2)
    const [removal, creation] = await whileLocked('customer_entities', source, () => [
      createSession(scope).run('customers.companies.delete', { body: { id: source } }),
      createSession(scope).run('customers.company_links.create', { linkTypeId: type.id, sourceCompanyId: source, targetCompanyId: target }),
    ])
    const companies = await orm.em.fork().count(CustomerEntity, { ...scope, id: source })
    const links = await orm.em.fork().count(CustomerCompanyLink, { ...scope, deletedAt: null })
    if (removal.status === 'fulfilled') {
      expect(creation).toMatchObject({ status: 'rejected', reason: { status: 404, body: { code: 'company_link_company_not_found' } } })
      expect({ companies, links }).toEqual({ companies: 0, links: 0 })
    } else {
      expect(removal.reason).toMatchObject({ status: 422, body: { code: 'COMPANY_HAS_DEPENDENTS' } })
      expect(creation.status).toBe('fulfilled')
      expect({ companies, links }).toEqual({ companies: 1, links: 1 })
    }
  }, 30_000)

  it('repeats an update and a delete after their undo, but not over a later edit', async () => {
    const scope = newScope()
    const type = await addType(scope, 'Franchise', 'parent_child')
    const [source, target] = await addCompanies(scope, 2)
    const [author, colleague] = [createSession(scope), createSession(scope)]
    const created = await author.run('customers.company_links.create', { linkTypeId: type.id, sourceCompanyId: source, targetCompanyId: target })
    const linkId = (created.result as { linkId: string }).linkId
    const readLink = () => orm.em.fork().findOneOrFail(CustomerCompanyLink, { id: linkId })

    const swap = { id: linkId, sourceCompanyId: target, targetCompanyId: source }
    const update = (await author.run('customers.company_links.update', swap)).logEntry as unknown as LoggedEntry
    await author.undo(update)
    expect((await readLink()).sourceCompanyEntityId).toBe(source)
    const repeated = (await author.redo('customers.company_links.update', swap, update)).logEntry as unknown as LoggedEntry
    expect((await readLink()).sourceCompanyEntityId).toBe(target)
    await author.undo(repeated)

    const [firstSwap, secondSwap] = [
      (await author.run('customers.company_links.update', swap)).logEntry as unknown as LoggedEntry,
      (await author.run('customers.company_links.update', { id: linkId, sourceCompanyId: source, targetCompanyId: target })).logEntry as unknown as LoggedEntry,
    ]
    await author.undo(secondSwap)
    expect((await readLink()).sourceCompanyEntityId).toBe(target)
    await author.undo(firstSwap)
    expect((await readLink()).sourceCompanyEntityId).toBe(source)

    const remove = (await author.run('customers.company_links.delete', { id: linkId })).logEntry as unknown as LoggedEntry
    await author.undo(remove)
    await colleague.run('customers.company_links.update', swap)
    await expect(author.redo('customers.company_links.delete', { id: linkId }, remove)).rejects.toMatchObject({
      status: 409,
      body: { code: 'company_link_replay_conflict' },
    })
    expect(await readLink()).toMatchObject({ deletedAt: null, sourceCompanyEntityId: target })
  }, 30_000)

  it('issues a fixed number of statements per relationship write, whatever the number of existing relationships', async () => {
    const scope = newScope()
    const type = await addType(scope, 'Franchise', 'parent_child')
    const [parent, ...children] = await addCompanies(scope, 30)
    const session = createSession(scope)
    const countStatements = async (run: () => Promise<unknown>) => {
      const query = jest.spyOn(Client.prototype, 'query')
      try {
        await run()
        return query.mock.calls
          .map(([statement]) => (typeof statement === 'string' ? statement : (statement as { text: string }).text))
          .filter((text) => /^\s*(select|insert|update|delete|with)\b/i.test(text)).length
      } finally {
        query.mockRestore()
      }
    }
    const link = (child: string) => session.run('customers.company_links.create', { linkTypeId: type.id, sourceCompanyId: parent, targetCompanyId: child })
    const view = () => loadCompanyLinksView(orm.em.fork(), scope, parent, { page: 1, pageSize: 100, search: null, linkTypeId: null, sort: 'name-asc' }, async (rows) => rows)
    const firstCreate = await countStatements(() => link(children[0]))
    const firstView = await countStatements(view)
    for (const child of children.slice(1, -1)) await link(child)
    const lastCreate = await countStatements(() => link(children[children.length - 1]))
    expect(lastCreate).toBe(firstCreate)
    expect((await view()).total).toBe(children.length)
    expect(await countStatements(view)).toBe(firstView)
    const [existing] = await orm.em.fork().find(CustomerCompanyLink, { ...scope, targetCompanyEntityId: children[0] })
    const partner = await addType(scope, 'Partner', 'equal')
    const directory = orm.em.fork()
    directory.create(Organization, { id: scope.organizationId, name: 'Links', tenant: directory.create(Tenant, { id: scope.tenantId, name: 'Links' }) })
    await directory.flush()
    const counts = {
      view: firstView,
      create: firstCreate,
      update: await countStatements(() => session.run('customers.company_links.update', { id: existing.id, linkTypeId: partner.id })),
      delete: await countStatements(() => session.run('customers.company_links.delete', { id: existing.id })),
      typeCreate: await countStatements(() => session.run('customers.company_link_types.create', { name: 'Supplier', dependencyType: 'equal' })),
      typeUpdate: await countStatements(() => session.run('customers.company_link_types.update', { id: partner.id, name: 'Ally' })),
      typeDelete: await countStatements(() => session.run('customers.company_link_types.delete', { id: partner.id })),
    }
    expect(counts).toEqual({ view: 3, create: 7, update: 6, delete: 4, typeCreate: 3, typeUpdate: 4, typeDelete: 4 })
  }, 60_000)
})
