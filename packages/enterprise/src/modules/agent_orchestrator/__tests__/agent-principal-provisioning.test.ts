import { provisionAgentPrincipal } from '../lib/identity/agentPrincipalService'
import { AgentPrincipal } from '../data/entities'
import { User, Role, RoleAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { syncAgentPrincipals } from '../lib/identity/syncAgentPrincipals'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'

jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn().mockResolvedValue(undefined),
}))

/**
 * In-memory EntityManager fake covering the surface the provisioning service uses
 * (transactional, find/findOne with relation-aware where-clauses, create, persist,
 * flush). Idempotency (one User/Role/AgentPrincipal per (org, agentDefinitionId))
 * and the non-interactive-credential property are behaviors of
 * provisionAgentPrincipal, so a fake EM exercises them without a DB; the
 * DB-backed path lives in integration.
 */
function createFakeEm() {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending = new Set<Record<string, unknown>>()
  const locks = new Map<string, Promise<void>>()
  const lockKeys: string[] = []
  let idSeq = 0

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  function matchValue(rowValue: unknown, condition: unknown): boolean {
    if (condition === null) return rowValue === null || rowValue === undefined
    if (rowValue instanceof Date && condition instanceof Date) {
      return rowValue.getTime() === condition.getTime()
    }
    if (typeof condition === 'object' && condition !== null && '$in' in condition) {
      const candidates = (condition as { $in?: unknown }).$in
      if (!Array.isArray(candidates)) return false
      const comparableValue = typeof rowValue === 'object' && rowValue !== null && 'id' in rowValue
        ? (rowValue as { id?: unknown }).id
        : rowValue
      return candidates.includes(comparableValue)
    }
    if (typeof condition === 'object' && condition !== null && '$contains' in condition) {
      const candidates = (condition as { $contains?: unknown }).$contains
      return Array.isArray(rowValue)
        && Array.isArray(candidates)
        && candidates.every((candidate) => rowValue.includes(candidate))
    }
    return rowValue === condition
  }
  function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => {
      if (key === '$or') {
        return Array.isArray(value) && value.some((condition) => (
          typeof condition === 'object' && condition !== null && matches(row, condition as Record<string, unknown>)
        ))
      }
      // Relation filters (e.g. { user }, { role }) compare the linked object identity.
      return matchValue(row[key], value)
    })
  }

  const em = {
    fork: () => em,
    async execute(_sql: string, _params: [string]): Promise<void> {
      throw new Error('[test] provisioning lock requires a transaction')
    },
    create(entity: unknown, data: Record<string, unknown>) {
      const row: Record<string, unknown> = { ...data }
      ;(row as { __entity?: unknown }).__entity = entity
      return row
    },
    persist(row: Record<string, unknown>) {
      pending.add(row)
      return em
    },
    async flush() {
      for (const row of Array.from(pending)) {
        if (!row.id) row.id = `id-${++idSeq}`
        const entity = (row as { __entity?: unknown }).__entity
        const store = storeFor(entity)
        // Mirror the identity map: re-persisting a managed row is a no-op append.
        if (!store.includes(row)) store.push(row)
        pending.delete(row)
      }
    },
    async findOne(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Record<string, unknown>) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
    async transactional<Result>(work: (transaction: typeof em) => Promise<Result>): Promise<Result> {
      let releaseLock: (() => void) | undefined
      const transaction = {
        ...em,
        async execute(sql: string, [key]: [string]) {
          expect(sql).toBe('select pg_advisory_xact_lock(hashtextextended(?, 0))')
          lockKeys.push(key)
          const previous = locks.get(key)
          locks.set(key, new Promise<void>((resolve) => { releaseLock = resolve }))
          await previous
        },
        fork(): never {
          throw new Error('[test] transaction EM should not be forked')
        },
        async transactional(): Promise<never> {
          throw new Error('[test] nested transaction should not be opened')
        },
      }
      try {
        return await work(transaction)
      } finally {
        releaseLock?.()
      }
    },
    // Expose the stores for assertions.
    __stores: stores,
    lockKeys,
  }
  return em
}

function createContainer(em: ReturnType<typeof createFakeEm>) {
  return {
    resolve(name: string) {
      if (name === 'em') {
        // The service forks the resolved em; return one whose .fork() yields the
        // same fake instance so all reads/writes share one in-memory store.
        return { ...em, fork: () => em }
      }
      throw new Error(`[test] unexpected resolve(${name})`)
    },
  } as unknown as import('awilix').AwilixContainer
}

const SCOPE = { tenantId: 'tenant-A', organizationId: 'org-A' }
const INPUT = {
  agentDefinitionId: 'deals.health_check',
  displayName: 'Deals Health Check',
  roleFeatures: ['customers.deals.view'],
  credentialMode: 'internal' as const,
}

describe('provisionAgentPrincipal', () => {
  it('provisions an agent User (kind=agent) + a scoped Role, attributed to a concrete user id', async () => {
    const em = createFakeEm()
    const container = createContainer(em)

    const result = await provisionAgentPrincipal(container, SCOPE, INPUT)

    const users = em.__stores.get(User) ?? []
    const roles = em.__stores.get(Role) ?? []
    const principals = em.__stores.get(AgentPrincipal) ?? []

    expect(users).toHaveLength(1)
    expect(users[0].kind).toBe('agent')
    expect(roles).toHaveLength(1)
    expect(roles[0].name).toBe('agent:deals.health_check')
    expect(principals).toHaveLength(1)

    // Internal-agent attribution: the principal resolves to the concrete User id.
    expect(result.userId).toBe(users[0].id)
    expect(result.roleId).toBe(roles[0].id)
    expect(result.principal.agentDefinitionId).toBe('deals.health_check')
  })

  it('is org-scoped: every provisioned row carries tenant_id + organization_id', async () => {
    const em = createFakeEm()
    const result = await provisionAgentPrincipal(createContainer(em), SCOPE, INPUT)
    expect(result.principal.tenantId).toBe('tenant-A')
    expect(result.principal.organizationId).toBe('org-A')
    const users = em.__stores.get(User) ?? []
    expect(users[0].tenantId).toBe('tenant-A')
    expect(users[0].organizationId).toBe('org-A')
  })

  it('internal credentialMode grants NO interactive credential (no password, unconfirmed)', async () => {
    const em = createFakeEm()
    const result = await provisionAgentPrincipal(createContainer(em), SCOPE, INPUT)

    const users = em.__stores.get(User) ?? []
    expect(users[0].passwordHash).toBeNull()
    expect(users[0].isConfirmed).toBe(false)
    // The interactive login flow has no credential to verify against.
    expect(result.interactiveLoginDisabled).toBe(true)
    expect(result.principal.credentialMode).toBe('internal')
  })

  it('grants the scoped role a least-privilege (non-super-admin) ACL with the requested features', async () => {
    const em = createFakeEm()
    await provisionAgentPrincipal(createContainer(em), SCOPE, INPUT)
    const acls = em.__stores.get(RoleAcl) ?? []
    expect(acls).toHaveLength(1)
    expect(acls[0].isSuperAdmin).toBe(false)
    expect(acls[0].featuresJson).toEqual(['customers.deals.view'])
    expect(acls[0].organizationsJson).toEqual(['org-A'])
  })

  it('links the agent User to its scoped role', async () => {
    const em = createFakeEm()
    await provisionAgentPrincipal(createContainer(em), SCOPE, INPUT)
    const links = em.__stores.get(UserRole) ?? []
    expect(links).toHaveLength(1)
  })

  it('is idempotent: a second call returns the same principal with no duplicate rows', async () => {
    const em = createFakeEm()
    const container = createContainer(em)

    const first = await provisionAgentPrincipal(container, SCOPE, INPUT)
    const second = await provisionAgentPrincipal(container, SCOPE, INPUT)

    expect(second.principal.id).toBe(first.principal.id)
    expect(second.userId).toBe(first.userId)
    expect(second.roleId).toBe(first.roleId)

    expect(em.__stores.get(User) ?? []).toHaveLength(1)
    expect(em.__stores.get(Role) ?? []).toHaveLength(1)
    expect(em.__stores.get(RoleAcl) ?? []).toHaveLength(1)
    expect(em.__stores.get(UserRole) ?? []).toHaveLength(1)
    expect(em.__stores.get(AgentPrincipal) ?? []).toHaveLength(1)
  })

  it('replaces revoked ACL and membership rows while preserving their history', async () => {
    const em = createFakeEm()
    const container = createContainer(em)
    const first = await provisionAgentPrincipal(container, SCOPE, INPUT)
    const revokedAcl = em.__stores.get(RoleAcl)![0]
    const revokedLink = em.__stores.get(UserRole)![0]
    const revokedAt = new Date()
    revokedAcl.deletedAt = revokedAt
    revokedLink.deletedAt = revokedAt
    revokedAcl.featuresJson = ['revoked.secret']

    const second = await provisionAgentPrincipal(container, SCOPE, INPUT)

    expect(second.userId).toBe(first.userId)
    expect(second.roleId).toBe(first.roleId)
    expect(second.principal.id).toBe(first.principal.id)
    expect(em.__stores.get(RoleAcl)).toHaveLength(2)
    expect(em.__stores.get(UserRole)).toHaveLength(2)
    expect(revokedAcl.deletedAt).toBe(revokedAt)
    expect(revokedAcl.featuresJson).toEqual(['revoked.secret'])
    expect(revokedLink.deletedAt).toBe(revokedAt)
    expect(em.__stores.get(RoleAcl)![1]).toMatchObject({
      featuresJson: INPUT.roleFeatures,
      isSuperAdmin: false,
      organizationsJson: [SCOPE.organizationId],
    })
    expect(em.__stores.get(RoleAcl)![1].deletedAt ?? null).toBeNull()
    expect(em.__stores.get(UserRole)![1].deletedAt ?? null).toBeNull()
  })

  it('coalesces concurrent provisions into one scoped, non-interactive identity', async () => {
    const em = createFakeEm()
    const container = createContainer(em)

    const [first, second] = await Promise.all([
      provisionAgentPrincipal(container, SCOPE, INPUT),
      provisionAgentPrincipal(container, SCOPE, { ...INPUT, roleFeatures: ['customers.deals.edit'] }),
    ])

    const lockKey = `agent_principal:${SCOPE.tenantId}:${INPUT.agentDefinitionId}`
    expect(em.lockKeys).toEqual([lockKey, lockKey])
    expect(second).toMatchObject({
      principal: { id: first.principal.id, ...SCOPE },
      userId: first.userId,
      roleId: first.roleId,
      interactiveLoginDisabled: true,
    })
    expect(em.__stores.get(AgentPrincipal)).toHaveLength(1)
    expect(em.__stores.get(User)).toHaveLength(1)
    expect(em.__stores.get(Role)).toHaveLength(1)
    expect(em.__stores.get(UserRole)).toHaveLength(1)
    expect(em.__stores.get(RoleAcl)).toEqual([expect.objectContaining({
      featuresJson: ['customers.deals.edit', 'customers.deals.view'],
      organizationsJson: [SCOPE.organizationId],
      isSuperAdmin: false,
    })])
  })

  it('preserves the declared role when declaration sync wins concurrent provisioning', async () => {
    const em = createFakeEm()
    const container = createContainer(em)
    const agent = {
      id: INPUT.agentDefinitionId,
      label: INPUT.displayName,
      principal: { roleFeatures: INPUT.roleFeatures },
    } as AgentRegistryEntry

    const [sync, external] = await Promise.all([
      syncAgentPrincipals(container, SCOPE, {
        agents: [agent],
        featureCatalog: INPUT.roleFeatures,
        disableUndeclared: false,
      }),
      provisionAgentPrincipal(container, SCOPE, {
        ...INPUT,
        credentialMode: 'authmd',
        roleFeatures: ['customers.deals.edit'],
      }),
    ])

    expect(sync.created).toEqual([agent.id])
    expect(em.__stores.get(AgentPrincipal)).toEqual([external.principal])
    expect(external.principal.credentialMode).toBe('internal')
    expect(external.interactiveLoginDisabled).toBe(true)
    expect(em.__stores.get(Role)).toEqual([expect.objectContaining({
      id: external.roleId,
      name: `agent:${agent.id}@${SCOPE.organizationId}`,
    })])
    expect(em.__stores.get(RoleAcl)).toEqual([expect.objectContaining({
      featuresJson: INPUT.roleFeatures,
      organizationsJson: [SCOPE.organizationId],
    })])
  })

  it('merges newly-requested role features on re-provision (idempotent ACL grant)', async () => {
    const em = createFakeEm()
    const container = createContainer(em)

    await provisionAgentPrincipal(container, SCOPE, INPUT)
    await provisionAgentPrincipal(container, SCOPE, {
      ...INPUT,
      roleFeatures: ['customers.deals.view', 'customers.deals.edit'],
    })

    const acls = em.__stores.get(RoleAcl) ?? []
    expect(acls).toHaveLength(1)
    expect(acls[0].featuresJson).toEqual(['customers.deals.edit', 'customers.deals.view'])
  })

  it('never narrows the role ACL on re-provision (mergeFeatures)', async () => {
    const em = createFakeEm()
    const container = createContainer(em)

    await provisionAgentPrincipal(container, SCOPE, {
      ...INPUT,
      roleFeatures: ['customers.deals.view', 'customers.deals.edit'],
    })
    await provisionAgentPrincipal(container, SCOPE, { ...INPUT, roleFeatures: [] })

    const acls = em.__stores.get(RoleAcl) ?? []
    expect(acls[0].featuresJson).toEqual(['customers.deals.edit', 'customers.deals.view'])
  })

  it.each([
    ['deals.health_check', 'org-A'],
    ['Invoice Triage/v2', '22222222-2222-4222-8222-222222222222'],
    ['ops.escalation-router', 'org-B'],
  ])('keeps the historical email and role name byte-identical for %s', async (agentDefinitionId, organizationId) => {
    const legacySlug = agentDefinitionId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    const legacyEmail = `agent+${legacySlug}+${organizationId}@agent.internal`
    const legacyRoleName = `agent:${agentDefinitionId}`

    const em = createFakeEm()
    await provisionAgentPrincipal(
      createContainer(em),
      { tenantId: 'tenant-A', organizationId },
      { ...INPUT, agentDefinitionId },
    )

    const users = em.__stores.get(User) ?? []
    const roles = em.__stores.get(Role) ?? []
    expect(users).toHaveLength(1)
    expect(users[0].email).toBe(legacyEmail)
    expect(users[0].emailHash).toBe(computeEmailHash(legacyEmail))
    expect(roles).toHaveLength(1)
    expect(roles[0].name).toBe(legacyRoleName)
  })

  it('resolves rows provisioned by the legacy implementation instead of duplicating them', async () => {
    const em = createFakeEm()
    const legacyEmail = 'agent+deals.health_check+org-A@agent.internal'
    const role = em.create(Role, { name: 'agent:deals.health_check', tenantId: 'tenant-A', minActiveHolders: 0 })
    const user = em.create(User, {
      email: legacyEmail,
      emailHash: computeEmailHash(legacyEmail),
      passwordHash: null,
      isConfirmed: false,
      kind: 'agent',
      name: 'Deals Health Check',
      tenantId: 'tenant-A',
      organizationId: 'org-A',
      deletedAt: null,
    })
    em.persist(role)
    em.persist(user)
    await em.flush()
    em.persist(em.create(RoleAcl, {
      role,
      tenantId: 'tenant-A',
      featuresJson: ['customers.deals.view'],
      isSuperAdmin: false,
      organizationsJson: ['org-A'],
    }))
    em.persist(em.create(UserRole, { user, role }))
    em.persist(em.create(AgentPrincipal, {
      tenantId: 'tenant-A',
      organizationId: 'org-A',
      userId: user.id,
      agentDefinitionId: 'deals.health_check',
      roleId: role.id,
      credentialMode: 'internal',
      enabled: true,
      deletedAt: null,
    }))
    await em.flush()

    const result = await provisionAgentPrincipal(createContainer(em), SCOPE, INPUT)

    expect(result.userId).toBe(user.id)
    expect(result.roleId).toBe(role.id)
    expect(em.__stores.get(User) ?? []).toHaveLength(1)
    expect(em.__stores.get(Role) ?? []).toHaveLength(1)
    expect(em.__stores.get(UserRole) ?? []).toHaveLength(1)
    expect(em.__stores.get(AgentPrincipal) ?? []).toHaveLength(1)
  })

  it('returns a declaratively provisioned principal untouched instead of widening its ACL', async () => {
    const em = createFakeEm()
    const role = em.create(Role, { name: 'agent:deals.health_check@org-A', tenantId: 'tenant-A', minActiveHolders: 0 })
    const user = em.create(User, {
      email: 'agent+deals.health_check-org-a+org-A@agent.internal',
      passwordHash: null,
      isConfirmed: false,
      kind: 'agent',
      tenantId: 'tenant-A',
      organizationId: 'org-A',
      deletedAt: null,
    })
    em.persist(role)
    em.persist(user)
    await em.flush()
    em.persist(em.create(AgentPrincipal, {
      tenantId: 'tenant-A',
      organizationId: 'org-A',
      userId: user.id,
      agentDefinitionId: 'deals.health_check',
      roleId: role.id,
      credentialMode: 'internal',
      enabled: true,
      deletedAt: null,
    }))
    await em.flush()

    const result = await provisionAgentPrincipal(createContainer(em), SCOPE, INPUT)

    expect(result.userId).toBe(user.id)
    expect(result.roleId).toBe(role.id)
    expect(em.__stores.get(Role) ?? []).toHaveLength(1)
    expect(em.__stores.get(RoleAcl) ?? []).toHaveLength(0)
    expect(em.__stores.get(UserRole) ?? []).toHaveLength(0)
  })
})
