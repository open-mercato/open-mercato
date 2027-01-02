/** @jest-environment node */
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { rebuildHierarchyForTenant } from '../hierarchy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const childId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

describeWithPostgres('hierarchy rebuild persistence', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'hierarchy_test', POSTGRES_USER: 'hierarchy_test', POSTGRES_PASSWORD: 'hierarchy_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [Tenant, Organization],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'hierarchy_test',
      user: 'hierarchy_test',
      password: 'hierarchy_test',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('does not write unchanged rows or rows belonging to another tenant', async () => {
    const em = orm!.em.fork()
    const tenant = em.create(Tenant, { id: tenantId, name: 'First' })
    const otherTenant = em.create(Tenant, { id: otherTenantId, name: 'Second' })
    em.create(Organization, { id: rootId, tenant, name: 'Root' })
    em.create(Organization, { id: childId, tenant, name: 'Child', parentId: rootId })
    em.create(Organization, { id: otherId, tenant: otherTenant, name: 'Other' })
    await em.flush()
    await rebuildHierarchyForTenant(em, tenantId)
    const snapshot = async () => em.getConnection().execute(
      'select id, xmin::text as version, updated_at from organizations order by id',
    )
    const before = await snapshot()
    em.clear()

    await rebuildHierarchyForTenant(em, tenantId)

    expect(await snapshot()).toEqual(before)
    expect(before).toHaveLength(3)

    await em.nativeUpdate(Organization, { id: childId, tenant: tenantId as never }, { parentId: null })
    em.clear()
    const beforeMoveRebuild = await snapshot()
    await rebuildHierarchyForTenant(em, tenantId)
    const afterMoveRebuild = await snapshot()
    const byId = (rows: Array<{ id: string; version: string }>, id: string) => rows.find((row) => row.id === id)
    expect(byId(afterMoveRebuild, rootId)?.version).not.toBe(byId(beforeMoveRebuild, rootId)?.version)
    expect(byId(afterMoveRebuild, childId)?.version).not.toBe(byId(beforeMoveRebuild, childId)?.version)
    expect(byId(afterMoveRebuild, otherId)).toEqual(byId(beforeMoveRebuild, otherId))
    em.clear()
    await rebuildHierarchyForTenant(em, tenantId)
    expect(await snapshot()).toEqual(afterMoveRebuild)
  }, 120_000)
})
