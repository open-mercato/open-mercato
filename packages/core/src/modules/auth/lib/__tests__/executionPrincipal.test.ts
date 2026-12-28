/**
 * @jest-environment node
 */
import type { AwilixContainer } from 'awilix'
import { computeEmailHash } from '../emailHash'

type Row = Record<string, unknown>

const stores = new Map<string, Row[]>()
const authorizationLockOrder: string[] = []

function storeFor(entity: unknown): Row[] {
  const name = typeof entity === 'function' ? entity.name : String(entity)
  if (!stores.has(name)) stores.set(name, [])
  return stores.get(name)!
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    const actual = row[key]
    if (value && typeof value === 'object' && '$in' in value && Array.isArray(value.$in)) {
      return value.$in.includes(actual)
    }
    if (value && typeof value === 'object' && 'id' in (value as Row)) {
      const target = actual as Row | undefined
      return (target?.id ?? actual) === (value as Row).id
    }
    return (actual ?? null) === (value ?? null)
  })
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row) =>
    storeFor(entity).find((row) => matches(row, where)) ?? null,
  ),
  findWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row) =>
    storeFor(entity).filter((row) => matches(row, where)),
  ),
}))

jest.mock('@open-mercato/core/modules/auth/lib/authorizationStateLocks', () => ({
  lockAuthorizationState: jest.fn(async (_em: unknown, targets: { userIds?: string[]; roleIds?: string[] }) => {
    if (targets.userIds?.length) authorizationLockOrder.push('user')
    if (targets.roleIds?.length) authorizationLockOrder.push('role')
  }),
}))

jest.mock('../../data/entities', () => ({
  Role: class Role {},
  RoleAcl: class RoleAcl {},
  User: class User {},
  UserRole: class UserRole {},
}))

import {
  executionPrincipalEmail,
  executionPrincipalRoleName,
  normalizeFeatureList,
  provisionExecutionPrincipal,
  resolveExecutionPrincipalUserId,
} from '../executionPrincipal'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const SCOPE = { tenantId: TENANT, organizationId: ORG }

let idSeq = 0

function createFakeEm() {
  const pending: Row[] = []
  const em = {
    fork: () => em,
    create: (entity: unknown, data: Row) => ({ ...data, __entity: entity }) as Row,
    persist: (row: Row) => {
      pending.push(row)
      return em
    },
    flush: async () => {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `row-${++idSeq}`
        const store = storeFor(row.__entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    transactional: async <T>(cb: (trx: unknown) => Promise<T>) => cb(em),
  }
  return em
}

const fakeEm = createFakeEm()
const container = {
  resolve: (name: string) => {
    if (name === 'em') return fakeEm
    throw new Error(`[internal] unexpected resolve(${name})`)
  },
} as unknown as AwilixContainer

beforeEach(() => {
  stores.clear()
  authorizationLockOrder.length = 0
  idSeq = 0
})

describe('deterministic identity', () => {
  it('derives the email and role name from the principal key alone', () => {
    expect(executionPrincipalEmail('workflow:def-1', ORG)).toBe(
      `principal+workflow-def-1+${ORG}@agent.internal`,
    )
    expect(executionPrincipalRoleName('workflow:def-1')).toBe('principal:workflow:def-1')
  })

  it('reproduces agent_orchestrator\'s existing naming under namePrefix "agent"', () => {
    // This is what makes migrating enterprise's provisionAgentPrincipal onto this
    // helper a no-op for every ALREADY-PROVISIONED row. If these strings drift,
    // the migration silently mints duplicate principals.
    expect(executionPrincipalEmail('task:abc', ORG, 'agent')).toBe(`agent+task-abc+${ORG}@agent.internal`)
    expect(executionPrincipalRoleName('task:abc', 'agent')).toBe('agent:task:abc')
  })

  it('normalizes feature lists to a deduped, sorted, blank-free set', () => {
    expect(normalizeFeatureList([' b.view ', 'a.view', 'a.view', '', 3 as unknown as string])).toEqual([
      'a.view',
      'b.view',
    ])
  })
})

describe('provisionExecutionPrincipal', () => {
  it('uses the caller transaction for all principal writes', async () => {
    const transactionalEm = createFakeEm()
    const transactional = jest.spyOn(transactionalEm, 'transactional')
    const resolve = jest.fn()
    const principal = await provisionExecutionPrincipal({ resolve } as unknown as AwilixContainer, SCOPE, {
      principalKey: 'workflow:transactional',
      features: ['customers.deals.view'],
      transactionalEm: transactionalEm as never,
    })

    expect(resolve).not.toHaveBeenCalled()
    expect(transactional).not.toHaveBeenCalled()
    expect(storeFor('User')[0].id).toBe(principal.userId)
    expect(storeFor('RoleAcl')[0].featuresJson).toEqual(['customers.deals.view'])
  })

  it('creates a login-less, non-super-admin principal scoped to one organization', async () => {
    const resolved = await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      displayName: 'Workflow claims',
      features: ['customers.deals.view'],
    })

    const user = storeFor('User')[0]
    expect(user.passwordHash).toBeNull()
    expect(user.isConfirmed).toBe(false)
    expect(user.kind).toBe('service')
    expect(user.tenantId).toBe(TENANT)
    expect(user.organizationId).toBe(ORG)
    expect(resolved.userId).toBe(user.id)

    const acl = storeFor('RoleAcl')[0]
    expect(acl.featuresJson).toEqual(['customers.deals.view'])
    expect(acl.isSuperAdmin).toBe(false)
    expect(acl.organizationsJson).toEqual([ORG])
    expect(storeFor('UserRole')).toHaveLength(1)
    expect(authorizationLockOrder).toEqual(['user', 'role'])
  })

  it('is idempotent: re-provisioning resolves the same rows', async () => {
    const first = await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['a.view'],
    })
    const second = await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['a.view'],
    })

    expect(second.userId).toBe(first.userId)
    expect(second.roleId).toBe(first.roleId)
    expect(storeFor('User')).toHaveLength(1)
    expect(storeFor('Role')).toHaveLength(1)
    expect(storeFor('RoleAcl')).toHaveLength(1)
    expect(storeFor('UserRole')).toHaveLength(1)
  })

  it('reuses a principal stored with the previous lookup pepper', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, LOOKUP_HASH_PEPPER: 'original-test-pepper' })
    const input = { principalKey: 'workflow:def-1', features: ['a.view'] }
    try {
      const original = await provisionExecutionPrincipal(container, SCOPE, input)
      process.env.LOOKUP_HASH_OLD_PEPPER = 'original-test-pepper'
      process.env.LOOKUP_HASH_PEPPER = 'replacement-test-pepper'

      await expect(resolveExecutionPrincipalUserId(fakeEm as never, input.principalKey, SCOPE)).resolves.toBe(original.userId)
      await expect(provisionExecutionPrincipal(container, SCOPE, input)).resolves.toEqual(original)
      expect(storeFor('User')).toHaveLength(1)
    } finally {
      env.restore()
    }
  })

  it('creates live ACL and membership rows without reviving revoked history', async () => {
    const input = { principalKey: 'workflow:def-1', features: ['a.view'] }
    const first = await provisionExecutionPrincipal(container, SCOPE, input)
    const revokedAcl = storeFor('RoleAcl')[0]
    const revokedLink = storeFor('UserRole')[0]
    const revokedAt = new Date()
    revokedAcl.deletedAt = revokedAt
    revokedLink.deletedAt = revokedAt
    revokedAcl.featuresJson = ['revoked.secret']

    const second = await provisionExecutionPrincipal(container, SCOPE, input)

    expect(second).toEqual(first)
    expect(storeFor('RoleAcl')).toHaveLength(2)
    expect(storeFor('UserRole')).toHaveLength(2)
    expect(revokedAcl.deletedAt).toBe(revokedAt)
    expect(revokedAcl.featuresJson).toEqual(['revoked.secret'])
    expect(revokedLink.deletedAt).toBe(revokedAt)
    expect(storeFor('RoleAcl')[1].featuresJson).toEqual(['a.view'])
    expect(storeFor('RoleAcl')[1].deletedAt ?? null).toBeNull()
    expect(storeFor('UserRole')[1].deletedAt ?? null).toBeNull()
  })

  it('REPLACES the role ACL so a grant can be narrowed, and clears a stale super-admin flag', async () => {
    await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['a.view', 'b.edit'],
    })
    const acl = storeFor('RoleAcl')[0]
    acl.isSuperAdmin = true

    await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['a.view'],
    })

    // Merging could never narrow an over-granted principal, which is the whole
    // point of re-scoping on every save.
    expect(acl.featuresJson).toEqual(['a.view'])
    expect(acl.isSuperAdmin).toBe(false)
  })

  it('merges only when explicitly asked (the enterprise compatibility mode)', async () => {
    await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['a.view'],
    })
    await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['b.view'],
      mergeFeatures: true,
    })

    expect(storeFor('RoleAcl')[0].featuresJson).toEqual(['a.view', 'b.view'])
  })

  it('refuses to repurpose a human User resolved by the deterministic email', async () => {
    storeFor('User').push({
      id: 'human-1',
      emailHash: computeEmailHash(executionPrincipalEmail('workflow:def-1', ORG)),
      tenantId: TENANT,
      deletedAt: null,
      kind: 'human',
    })

    await expect(
      provisionExecutionPrincipal(container, SCOPE, {
        principalKey: 'workflow:def-1',
        features: ['a.view'],
      }),
    ).rejects.toThrow('[internal] resolved a human User')
  })

  it('refuses a pre-existing role with human holders and never writes features into it (#13927)', async () => {
    const preCreatedRole = {
      id: 'precreated-role-1',
      name: executionPrincipalRoleName('workflow:def-hijack'),
      tenantId: TENANT,
      deletedAt: null,
    }
    const humanHolder = {
      id: 'human-attacker-1',
      email: 'attacker@example.com',
      emailHash: computeEmailHash('attacker@example.com'),
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      kind: 'human',
    }
    storeFor('Role').push(preCreatedRole)
    storeFor('User').push(humanHolder)
    storeFor('UserRole').push({
      id: 'link-human-1',
      user: humanHolder,
      role: preCreatedRole,
      deletedAt: null,
    })

    await expect(
      provisionExecutionPrincipal(container, SCOPE, {
        principalKey: 'workflow:def-hijack',
        features: ['staff.leave_requests.manage'],
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('human or non-principal holders') },
    })

    expect(storeFor('RoleAcl')).toHaveLength(0)
    expect(storeFor('User')).toHaveLength(1)
    expect(storeFor('UserRole')).toHaveLength(1)
  })

  it('refuses a pre-existing role when the human UserRole link is unpopulated (id reference only) (#13927)', async () => {
    const preCreatedRole = {
      id: 'precreated-role-ref',
      name: executionPrincipalRoleName('workflow:def-ref'),
      tenantId: TENANT,
      deletedAt: null,
    }
    const humanHolder = {
      id: 'human-ref-1',
      email: 'ref-attacker@example.com',
      emailHash: computeEmailHash('ref-attacker@example.com'),
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      kind: 'human',
    }
    storeFor('Role').push(preCreatedRole)
    storeFor('User').push(humanHolder)
    storeFor('UserRole').push({
      id: 'link-human-ref',
      user: humanHolder.id,
      role: preCreatedRole,
      deletedAt: null,
    })

    await expect(
      provisionExecutionPrincipal(container, SCOPE, {
        principalKey: 'workflow:def-ref',
        features: ['staff.leave_requests.manage'],
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('human or non-principal holders') },
    })

    expect(storeFor('RoleAcl')).toHaveLength(0)
  })

  it('refuses an existing technical role if a human holder was also attached to it (#13927)', async () => {
    await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-mixed',
      features: ['workflows.definitions.view'],
    })
    const role = storeFor('Role')[0]
    const existingAcl = storeFor('RoleAcl')[0]
    const humanHolder = {
      id: 'human-attached-1',
      email: 'attached@example.com',
      emailHash: computeEmailHash('attached@example.com'),
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      kind: 'human',
    }
    storeFor('User').push(humanHolder)
    storeFor('UserRole').push({
      id: 'link-human-attached',
      user: humanHolder,
      role,
      deletedAt: null,
    })

    await expect(
      provisionExecutionPrincipal(container, SCOPE, {
        principalKey: 'workflow:def-mixed',
        features: ['staff.leave_requests.manage'],
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('human or non-principal holders') },
    })

    expect(existingAcl.featuresJson).toEqual(['workflows.definitions.view'])
  })

  it('refuses a pre-existing role with no technical principal provenance (#13927)', async () => {
    storeFor('Role').push({
      id: 'precreated-empty-role',
      name: executionPrincipalRoleName('workflow:def-empty'),
      tenantId: TENANT,
      deletedAt: null,
    })

    await expect(
      provisionExecutionPrincipal(container, SCOPE, {
        principalKey: 'workflow:def-empty',
        features: ['staff.leave_requests.manage'],
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('was not provisioned for this principal') },
    })

    expect(storeFor('RoleAcl')).toHaveLength(0)
    expect(storeFor('User')).toHaveLength(0)
    expect(storeFor('UserRole')).toHaveLength(0)
  })

  it('refuses a soft-deleted pre-existing role (#13927)', async () => {
    storeFor('Role').push({
      id: 'deleted-role',
      name: executionPrincipalRoleName('workflow:def-deleted'),
      tenantId: TENANT,
      deletedAt: new Date(),
    })

    await expect(
      provisionExecutionPrincipal(container, SCOPE, {
        principalKey: 'workflow:def-deleted',
        features: ['a.view'],
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('deleted') },
    })

    expect(storeFor('RoleAcl')).toHaveLength(0)
  })

  it('allows multi-org legacy agent provisioning to share an agent:* role held only by matching agent principals', async () => {
    const orgB = '33333333-3333-4333-8333-333333333333'
    const first = await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'deals.shared_agent',
      features: ['customers.deals.view'],
      kind: 'agent',
      namePrefix: 'agent',
      mergeFeatures: true,
    })
    const second = await provisionExecutionPrincipal(container, { tenantId: TENANT, organizationId: orgB }, {
      principalKey: 'deals.shared_agent',
      features: ['customers.deals.edit'],
      kind: 'agent',
      namePrefix: 'agent',
      mergeFeatures: true,
    })

    expect(second.roleId).toBe(first.roleId)
    expect(second.userId).not.toBe(first.userId)
    expect(storeFor('RoleAcl')[0].featuresJson).toEqual(['customers.deals.edit', 'customers.deals.view'])
  })
})

describe('resolveExecutionPrincipalUserId', () => {
  it('returns null for a principal that was never provisioned', async () => {
    expect(await resolveExecutionPrincipalUserId(fakeEm as never, 'workflow:missing', SCOPE)).toBeNull()
  })

  it('resolves the same user the provisioner created', async () => {
    const resolved = await provisionExecutionPrincipal(container, SCOPE, {
      principalKey: 'workflow:def-1',
      features: ['a.view'],
    })
    expect(await resolveExecutionPrincipalUserId(fakeEm as never, 'workflow:def-1', SCOPE)).toBe(
      resolved.userId,
    )
  })

  it('ignores a human user occupying the deterministic execution principal email (#13873)', async () => {
    storeFor('User').push({
      id: 'human-impersonator',
      emailHash: computeEmailHash(executionPrincipalEmail('workflow:hijack', ORG)),
      tenantId: TENANT,
      deletedAt: null,
      kind: 'human',
    })

    expect(
      await resolveExecutionPrincipalUserId(fakeEm as never, 'workflow:hijack', SCOPE),
    ).toBeNull()
  })

  it('resolves both service and agent execution principals', async () => {
    storeFor('User').push({
      id: 'agent-principal-1',
      emailHash: computeEmailHash(executionPrincipalEmail('task:agent-1', ORG, 'agent')),
      tenantId: TENANT,
      deletedAt: null,
      kind: 'agent',
    })

    expect(
      await resolveExecutionPrincipalUserId(fakeEm as never, 'task:agent-1', SCOPE, 'agent'),
    ).toBe('agent-principal-1')
  })
})
