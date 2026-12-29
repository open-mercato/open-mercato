/**
 * Real-PostgreSQL concurrency & idempotency integration test for agent principal
 * provisioning (#8919).
 *
 * Exercises `provisionAgentPrincipal` and `syncAgentPrincipals` concurrently against
 * PostgreSQL 16 with production unique indexes (`agent_principals_org_agent_uq`,
 * `roles(tenant_id, name)`, `users_tenant_email_hash_uniq`) and real advisory/row locks.
 */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import type { AwilixContainer } from 'awilix'
import { MikroORM } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AgentPrincipal } from '../data/entities'
import {
  provisionAgentPrincipal,
  resolveAgentPrincipal,
} from '../lib/identity/agentPrincipalService'
import {
  declarativeAgentPrincipalRoleName,
  syncAgentPrincipals,
} from '../lib/identity/syncAgentPrincipals'
import { inAgentPrincipalProvisioningTransaction } from '../lib/identity/principalProvisioningTransaction'
import { provisionExecutionPrincipal } from '@open-mercato/core/modules/auth/lib/executionPrincipal'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'

const mockEmit = jest.fn(async () => undefined)
jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => mockEmit(...(args as [])),
}))

const EXPLICIT_URL = process.env.OM_AGENT_PRINCIPAL_PG_URL ?? ''
const runsAgainstPostgres = Boolean(EXPLICIT_URL) || process.env.OM_PG_INTEGRATION === '1'
const maybe = runsAgainstPostgres ? describe : describe.skip

function makeContainer(orm: MikroORM): AwilixContainer {
  return {
    resolve(name: string) {
      if (name === 'em') return orm.em
      throw new Error(`[test] unexpected resolve(${name})`)
    },
  } as unknown as AwilixContainer
}

maybe('agent principal provisioning PostgreSQL concurrency (#8919)', () => {
  let orm: MikroORM
  let stopContainer: (() => Promise<void>) | undefined

  beforeAll(async () => {
    let clientUrl = EXPLICIT_URL
    if (!clientUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      const container = await new GenericContainer('postgres:16')
        .withEnvironment({
          POSTGRES_DB: 'om_principal_pg',
          POSTGRES_USER: 'postgres',
          POSTGRES_PASSWORD: 'postgres',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      clientUrl = `postgres://postgres:postgres@${container.getHost()}:${container.getMappedPort(5432)}/om_principal_pg`
      stopContainer = async () => {
        await container.stop()
      }
    }

    orm = await MikroORM.init({
      entities: [User, Role, RoleAcl, UserRole, UserAcl, AgentPrincipal],
      clientUrl,
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      pool: { min: 2, max: 12 },
    })
    await orm.schema.refresh()
    await orm.em.execute(
      'create unique index if not exists "users_tenant_email_hash_uniq" on "users" ("tenant_id", "email_hash") where "deleted_at" is null and "email_hash" is not null',
    )
  }, 120_000)

  afterAll(async () => {
    if (orm) await orm.close(true)
    if (stopContainer) await stopContainer()
  })

  beforeEach(() => {
    mockEmit.mockClear()
  })

  test('coalesces concurrent provisionAgentPrincipal calls onto a single principal without unique violations', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const scope = { tenantId, organizationId }
    const container = makeContainer(orm)
    const agentDefinitionId = 'deals.concurrent_external'
    const featureSets = [
      ['customers.deals.view'],
      ['customers.deals.edit'],
      ['customers.deals.view', 'customers.people.view'],
      ['customers.companies.view'],
      ['customers.deals.view'],
      ['customers.deals.edit', 'customers.companies.view'],
    ]

    const results = await Promise.all(
      featureSets.map((roleFeatures) =>
        provisionAgentPrincipal(container, scope, {
          agentDefinitionId,
          displayName: 'Concurrent External Agent',
          roleFeatures,
          credentialMode: 'internal',
        }),
      ),
    )

    const [first] = results
    for (const resolved of results) {
      expect(resolved.principal.id).toBe(first.principal.id)
      expect(resolved.userId).toBe(first.userId)
      expect(resolved.roleId).toBe(first.roleId)
      expect(resolved.interactiveLoginDisabled).toBe(true)
    }

    const verifyEm = orm.em.fork()
    const principals = await verifyEm.find(AgentPrincipal, { tenantId, organizationId, agentDefinitionId, deletedAt: null })
    const users = await verifyEm.find(User, { tenantId, organizationId, deletedAt: null })
    const roles = await verifyEm.find(Role, { tenantId, name: `agent:${agentDefinitionId}` })
    const acls = await verifyEm.find(RoleAcl, { tenantId, role: roles[0], deletedAt: null })
    const links = await verifyEm.find(UserRole, { user: users[0], role: roles[0], deletedAt: null })

    expect(principals).toHaveLength(1)
    expect(users).toHaveLength(1)
    expect(users[0].kind).toBe('agent')
    expect(users[0].passwordHash).toBeNull()
    expect(users[0].isConfirmed).toBe(false)
    expect(roles).toHaveLength(1)
    expect(acls).toHaveLength(1)
    expect(acls[0].isSuperAdmin).toBe(false)
    expect(acls[0].organizationsJson).toEqual([organizationId])
    expect(acls[0].featuresJson).toEqual([
      'customers.companies.view',
      'customers.deals.edit',
      'customers.deals.view',
      'customers.people.view',
    ])
    expect(links).toHaveLength(1)
  })

  test('converges concurrent syncAgentPrincipals and provisionAgentPrincipal onto one principal while preserving winner ownership', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const scope = { tenantId, organizationId }
    const container = makeContainer(orm)
    const agentDefinitionId = 'deals.concurrent_mixed'
    const declaredFeatures = ['customers.deals.view']
    const agent = {
      id: agentDefinitionId,
      label: 'Mixed Agent',
      principal: { roleFeatures: declaredFeatures },
    } as AgentRegistryEntry

    const [syncResult, externalResult] = await Promise.all([
      syncAgentPrincipals(container, scope, {
        agents: [agent],
        featureCatalog: declaredFeatures,
        disableUndeclared: false,
      }),
      provisionAgentPrincipal(container, scope, {
        agentDefinitionId,
        displayName: 'Mixed Agent',
        roleFeatures: ['customers.deals.edit'],
        credentialMode: 'authmd',
      }),
    ])

    const verifyEm = orm.em.fork()
    const principals = await verifyEm.find(AgentPrincipal, { tenantId, organizationId, agentDefinitionId, deletedAt: null })
    expect(principals).toHaveLength(1)
    expect(principals[0].id).toBe(externalResult.principal.id)

    const role = await verifyEm.findOneOrFail(Role, { id: principals[0].roleId, tenantId })
    const acl = await verifyEm.findOneOrFail(RoleAcl, { role, tenantId, deletedAt: null })

    if (syncResult.created.includes(agentDefinitionId)) {
      expect(syncResult.reused).toEqual([])
      expect(principals[0].credentialMode).toBe('internal')
      expect(role.name).toBe(declarativeAgentPrincipalRoleName(agentDefinitionId, organizationId))
      expect(acl.featuresJson).toEqual(declaredFeatures)
      expect(mockEmit).toHaveBeenCalledTimes(1)
    } else {
      expect(syncResult.created).toEqual([])
      expect(syncResult.reused).toEqual([agentDefinitionId])
      expect(principals[0].credentialMode).toBe('authmd')
      expect(role.name).toBe(`agent:${agentDefinitionId}`)
      expect(acl.featuresJson).toEqual(['customers.deals.edit'])
      expect(mockEmit).not.toHaveBeenCalled()
    }
  })

  test('serializes concurrent syncAgentPrincipals calls so creation and event emission happen once', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const scope = { tenantId, organizationId }
    const container = makeContainer(orm)
    const agentDefinitionId = 'deals.concurrent_sync'
    const agent = {
      id: agentDefinitionId,
      label: 'Concurrent Sync Agent',
      principal: { roleFeatures: ['customers.deals.view'] },
    } as AgentRegistryEntry

    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        syncAgentPrincipals(container, scope, {
          agents: [agent],
          featureCatalog: ['customers.deals.view'],
          disableUndeclared: false,
        }),
      ),
    )

    const createdCount = results.filter((entry) => entry.created.includes(agentDefinitionId)).length
    const syncedCount = results.filter((entry) => entry.synced.includes(agentDefinitionId)).length
    expect(createdCount).toBe(1)
    expect(syncedCount).toBe(3)
    expect(mockEmit).toHaveBeenCalledTimes(1)

    const verifyEm = orm.em.fork()
    const principals = await verifyEm.find(AgentPrincipal, { tenantId, organizationId, agentDefinitionId, deletedAt: null })
    expect(principals).toHaveLength(1)
  })

  test('serializes concurrent multi-org legacy provisioning on the shared tenant role and preserves tenant/org scoping', async () => {
    const tenantId = randomUUID()
    const otherTenantId = randomUUID()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const container = makeContainer(orm)
    const agentDefinitionId = 'deals.multi_org_shared_role'

    const [resA, resB] = await Promise.all([
      provisionAgentPrincipal(container, { tenantId, organizationId: orgA }, {
        agentDefinitionId,
        roleFeatures: ['customers.deals.view'],
        credentialMode: 'internal',
      }),
      provisionAgentPrincipal(container, { tenantId, organizationId: orgB }, {
        agentDefinitionId,
        roleFeatures: ['customers.deals.edit'],
        credentialMode: 'internal',
      }),
    ])

    expect(resA.roleId).toBe(resB.roleId)
    expect(resA.userId).not.toBe(resB.userId)
    expect(resA.principal.id).not.toBe(resB.principal.id)

    const resolvedA = await resolveAgentPrincipal(container, { tenantId, organizationId: orgA }, agentDefinitionId)
    const resolvedB = await resolveAgentPrincipal(container, { tenantId, organizationId: orgB }, agentDefinitionId)
    const crossTenant = await resolveAgentPrincipal(container, { tenantId: otherTenantId, organizationId: orgA }, agentDefinitionId)

    expect(resolvedA?.id).toBe(resA.principal.id)
    expect(resolvedB?.id).toBe(resB.principal.id)
    expect(crossTenant).toBeNull()
  })

  test('rolls back core auth rows atomically when provisioning fails mid-transaction', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const scope = { tenantId, organizationId }
    const container = makeContainer(orm)
    const agentDefinitionId = 'deals.rollback_check'

    await expect(
      inAgentPrincipalProvisioningTransaction(container, scope, agentDefinitionId, async (em) => {
        await provisionExecutionPrincipal(container, scope, {
          principalKey: agentDefinitionId,
          displayName: 'Rollback Check Agent',
          features: ['customers.deals.view'],
          kind: 'agent',
          namePrefix: 'agent',
          mergeFeatures: true,
          transactionalEm: em,
        })
        throw new Error('simulated failure after auth writes')
      }),
    ).rejects.toThrow('simulated failure after auth writes')

    const verifyEm = orm.em.fork()
    expect(await verifyEm.find(User, { tenantId, organizationId })).toHaveLength(0)
    expect(await verifyEm.find(Role, { tenantId, name: `agent:${agentDefinitionId}` })).toHaveLength(0)
    expect(await verifyEm.find(RoleAcl, { tenantId })).toHaveLength(0)
    expect(await verifyEm.find(AgentPrincipal, { tenantId, organizationId })).toHaveLength(0)
  })
})
