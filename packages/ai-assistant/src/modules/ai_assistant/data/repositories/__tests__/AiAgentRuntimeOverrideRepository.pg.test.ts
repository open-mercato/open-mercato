/** @jest-environment node */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { AiAgentRuntimeOverride } from '../../entities'
import { AiAgentRuntimeOverrideRepository } from '../AiAgentRuntimeOverrideRepository'

const explicitPgUrl = process.env.OM_AI_ASSISTANT_PG_URL ?? ''
const describeWithPostgres = explicitPgUrl || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('AiAgentRuntimeOverrideRepository organization inheritance against PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  let schemaReady = false
  let tenantId: string
  let otherTenantId: string
  let organizationId: string
  let siblingOrganizationId: string

  beforeAll(async () => {
    let connectionUrl = explicitPgUrl
    if (!connectionUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16')
        .withEnvironment({
          POSTGRES_DB: 'ai_runtime_scope_test',
          POSTGRES_USER: 'ai_runtime_scope_test',
          POSTGRES_PASSWORD: 'ai_runtime_scope_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      connectionUrl = `postgres://ai_runtime_scope_test:ai_runtime_scope_test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/ai_runtime_scope_test`
    }
    orm = await MikroORM.init({
      clientUrl: connectionUrl,
      entities: [AiAgentRuntimeOverride],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: false,
    })
    await orm.schema.create()
    schemaReady = true
  })

  beforeEach(() => {
    tenantId = randomUUID()
    otherTenantId = randomUUID()
    organizationId = randomUUID()
    siblingOrganizationId = randomUUID()
  })

  afterEach(async () => {
    if (!schemaReady) return
    await orm?.em.nativeDelete(AiAgentRuntimeOverride, { tenantId: { $in: [tenantId, otherTenantId] } })
    orm?.em.clear()
  })

  afterAll(async () => {
    try {
      if (schemaReady) await orm?.schema.drop()
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  function repository() {
    if (!orm) throw new Error('[internal] PostgreSQL fixture is unavailable')
    return new AiAgentRuntimeOverrideRepository(orm.em.fork({ clear: true }))
  }

  async function seed(scope: { tenantId: string; organizationId: string | null }, modelId: string) {
    if (!orm) throw new Error('[internal] PostgreSQL fixture is unavailable')
    const entityManager = orm.em.fork({ clear: true })
    const row = entityManager.create(AiAgentRuntimeOverride, {
      id: randomUUID(),
      ...scope,
      agentId: null,
      providerId: 'openai',
      modelId,
      inputModeration: null,
      createdAt: new Date('2026-12-29T00:00:00.000Z'),
      updatedAt: new Date('2026-12-29T00:00:00.000Z'),
    })
    await entityManager.flush()
    return row
  }

  it('inherits only its tenant default while exact editable scope stays absent', async () => {
    const tenantRow = await seed({ tenantId, organizationId: null }, 'tenant-default')
    await seed({ tenantId: otherTenantId, organizationId: null }, 'other-tenant-default')
    await seed({ tenantId, organizationId: siblingOrganizationId }, 'sibling-default')

    const inherited = await repository().getDefault({ tenantId, organizationId, agentId: null })
    expect(inherited).toMatchObject({ id: tenantRow.id, tenantId, organizationId: null, modelId: 'tenant-default' })
    expect(await repository().getExact({ tenantId, organizationId, agentId: null })).toBeNull()
    expect(await repository().getDefault({ tenantId: randomUUID(), organizationId, agentId: null })).toBeNull()
    expect(await repository().getExact({ tenantId: otherTenantId, organizationId: siblingOrganizationId, agentId: null })).toBeNull()
  })

  it('prefers its own organization row and clears only that row, retaining inherited tenant data', async () => {
    const tenantRow = await seed({ tenantId, organizationId: null }, 'tenant-default')
    const ownRow = await seed({ tenantId, organizationId }, 'organization-default')
    await seed({ tenantId, organizationId: siblingOrganizationId }, 'sibling-default')

    expect(await repository().getDefault({ tenantId, organizationId, agentId: null })).toMatchObject({
      id: ownRow.id, organizationId, modelId: 'organization-default',
    })
    expect(await repository().getExact({ tenantId, organizationId, agentId: null })).toMatchObject({
      id: ownRow.id, updatedAt: ownRow.updatedAt,
    })

    await repository().clearDefault({ tenantId, organizationId, agentId: null, expectedUpdatedAt: ownRow.updatedAt.toISOString() })

    expect(await repository().getExact({ tenantId, organizationId, agentId: null })).toBeNull()
    expect(await repository().getDefault({ tenantId, organizationId, agentId: null })).toMatchObject({
      id: tenantRow.id, organizationId: null, modelId: 'tenant-default',
    })
    expect(await repository().getExact({ tenantId, organizationId: null, agentId: null })).toMatchObject({
      id: tenantRow.id, modelId: 'tenant-default', updatedAt: tenantRow.updatedAt,
    })
    expect(await repository().getExact({ tenantId, organizationId: siblingOrganizationId, agentId: null })).toMatchObject({
      modelId: 'sibling-default',
    })
  })
})
