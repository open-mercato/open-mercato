/** @jest-environment node */

import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CustomerDictionaryEntry, CustomerEntity, CustomerEntityRole } from '../../data/entities'
import '../entity-roles'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/commands/helpers')>('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => {}),
  emitCrudUndoSideEffects: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entity, where, options),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const parentOrgId = '22222222-2222-4222-8222-222222222221'
const orgId = '22222222-2222-4222-8222-222222222222'
const siblingOrgId = '22222222-2222-4222-8222-222222222223'
const entityId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const missingUserId = '00000000-0000-4000-8000-000000000000'
const deletedUserId = '44444444-4444-4444-8444-444444444445'
const otherTenantUserId = '44444444-4444-4444-8444-444444444446'
const roleId = '55555555-5555-4555-8555-555555555555'

function makeHarness(overrides?: {
  dictionaryEntries?: Array<{ id: string; tenantId: string; organizationId: string; kind: string; value: string }>
  existingRoles?: Array<Record<string, unknown>>
  flushError?: unknown
}) {
  const organizations = [
    { id: orgId, tenant: tenantId, deletedAt: null, ancestorIds: [parentOrgId] },
    { id: parentOrgId, tenant: tenantId, deletedAt: null, ancestorIds: [] },
  ]
  const entities = [
    { id: entityId, kind: 'company', tenantId, organizationId: orgId, deletedAt: null },
  ]
  const users = [
    { id: userId, tenantId, deletedAt: null },
    { id: deletedUserId, tenantId, deletedAt: new Date('2026-01-01T00:00:00.000Z') },
    { id: otherTenantUserId, tenantId: otherTenantId, deletedAt: null },
  ]
  const dictionaryEntries = overrides?.dictionaryEntries ?? [
    { id: 'dict-1', tenantId, organizationId: orgId, kind: 'person_company_role', value: 'budget_holder' },
    { id: 'dict-2', tenantId, organizationId: parentOrgId, kind: 'person_company_role', value: 'inherited_role' },
    { id: 'dict-3', tenantId, organizationId: siblingOrgId, kind: 'person_company_role', value: 'sibling_only_role' },
    { id: 'dict-4', tenantId: otherTenantId, organizationId: orgId, kind: 'person_company_role', value: 'foreign_tenant_role' },
  ]
  const roles = overrides?.existingRoles ?? []

  const matchesWhere = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, expected]) => {
      if (expected === undefined) return true
      if (expected && typeof expected === 'object' && '$in' in (expected as Record<string, unknown>)) {
        return ((expected as { $in: unknown[] }).$in).includes(row[key])
      }
      return (row[key] ?? null) === (expected ?? null)
    })

  const em = {
    fork: () => em,
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Organization) return organizations.find((row) => matchesWhere(row, where)) ?? null
      if (entity === CustomerEntity) return entities.find((row) => matchesWhere(row, where)) ?? null
      if (entity === CustomerDictionaryEntry) return dictionaryEntries.find((row) => matchesWhere(row, where)) ?? null
      if (entity === User) return users.find((row) => matchesWhere(row, where)) ?? null
      if (entity === CustomerEntityRole) return roles.find((row) => matchesWhere(row, where)) ?? null
      return null
    }),
    create: jest.fn((_entity: unknown, values: Record<string, unknown>) => ({ id: roleId, ...values })),
    persist: jest.fn(),
    flush: jest.fn(async () => {
      if (overrides?.flushError) throw overrides.flushError
    }),
  }

  const ctx: CommandRuntimeContext = {
    auth: { sub: userId, tenantId, orgId },
    organizationScope: null,
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
    container: {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return {}
        throw new Error(`Unexpected token: ${token}`)
      },
    } as unknown as CommandRuntimeContext['container'],
  }

  return { em, ctx }
}

describe('customers.entityRoles commands', () => {
  it('accepts configured local and ancestor-inherited role types for an existing same-tenant user', async () => {
    const createCommand = commandRegistry.get('customers.entityRoles.create')!
    for (const roleType of ['budget_holder', 'inherited_role']) {
      const { em, ctx } = makeHarness()
      const result = await createCommand.execute(
        { entityType: 'company', entityId, roleType, userId, organizationId: orgId, tenantId },
        ctx,
      )
      expect(result).toMatchObject({ roleId })
      expect(em.flush).toHaveBeenCalledTimes(1)
    }
  })

  it.each(['not_a_role_xyz', 'sibling_only_role', 'foreign_tenant_role', 'BUDGET_HOLDER'])(
    'rejects role type "%s" with 400 before writing',
    async (roleType) => {
      const { em, ctx } = makeHarness()
      const createCommand = commandRegistry.get('customers.entityRoles.create')!

      await expect(
        createCommand.execute(
          { entityType: 'company', entityId, roleType, userId, organizationId: orgId, tenantId },
          ctx,
        ),
      ).rejects.toMatchObject({
        status: 400,
        body: {
          error: 'Role type is not configured in the dictionary',
          fieldErrors: { roleType: 'Role type is not configured in the dictionary' },
        },
      })
      expect(em.create).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['missing', missingUserId],
    ['soft-deleted', deletedUserId],
    ['cross-tenant', otherTenantUserId],
  ])('rejects a %s userId on create with 400 before writing', async (_label, candidateUserId) => {
    const { em, ctx } = makeHarness()
    const createCommand = commandRegistry.get('customers.entityRoles.create')!

    await expect(
      createCommand.execute(
        { entityType: 'company', entityId, roleType: 'budget_holder', userId: candidateUserId, organizationId: orgId, tenantId },
        ctx,
      ),
    ).rejects.toMatchObject({
      status: 400,
      body: {
        error: 'User not found',
        fieldErrors: { userId: 'User not found' },
      },
    })
    expect(em.create).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('returns 409 when the role type is already actively assigned', async () => {
    const { em, ctx } = makeHarness({
      existingRoles: [{
        id: roleId,
        entityType: 'company',
        entityId,
        roleType: 'budget_holder',
        userId,
        organizationId: orgId,
        tenantId,
        deletedAt: null,
      }],
    })
    const createCommand = commandRegistry.get('customers.entityRoles.create')!

    await expect(
      createCommand.execute(
        { entityType: 'company', entityId, roleType: 'budget_holder', userId, organizationId: orgId, tenantId },
        ctx,
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'Role type already assigned for this entity' },
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('maps a concurrent active-role unique constraint violation (23505) to 409', async () => {
    const { ctx } = makeHarness({
      flushError: { cause: { code: '23505', constraint: 'customer_entity_roles_active_unique' } },
    })
    const createCommand = commandRegistry.get('customers.entityRoles.create')!

    await expect(
      createCommand.execute(
        { entityType: 'company', entityId, roleType: 'budget_holder', userId, organizationId: orgId, tenantId },
        ctx,
      ),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'Role type already assigned for this entity' },
    })
  })

  it('rethrows unrelated 23505 violations on create', async () => {
    const unrelated = Object.assign(new Error('pk conflict'), { code: '23505', constraint: 'customer_entity_roles_pkey' })
    const { ctx } = makeHarness({ flushError: unrelated })
    const createCommand = commandRegistry.get('customers.entityRoles.create')!

    await expect(
      createCommand.execute(
        { entityType: 'company', entityId, roleType: 'budget_holder', userId, organizationId: orgId, tenantId },
        ctx,
      ),
    ).rejects.toBe(unrelated)
  })

  it('returns 404 on update/delete when the role does not exist', async () => {
    const { ctx } = makeHarness()
    const updateCommand = commandRegistry.get('customers.entityRoles.update')!
    const deleteCommand = commandRegistry.get('customers.entityRoles.delete')!

    await expect(
      updateCommand.execute({ id: roleId, userId, organizationId: orgId, tenantId }, ctx),
    ).rejects.toMatchObject({ status: 404, body: { error: 'Role not found' } })
    await expect(
      deleteCommand.execute({ id: roleId, organizationId: orgId, tenantId }, ctx),
    ).rejects.toMatchObject({ status: 404, body: { error: 'Role not found' } })
  })

  it.each([
    ['missing', missingUserId],
    ['soft-deleted', deletedUserId],
    ['cross-tenant', otherTenantUserId],
  ])('rejects a %s userId on update with 400 without modifying the role', async (_label, candidateUserId) => {
    const existingRole = {
      id: roleId,
      entityType: 'company',
      entityId,
      roleType: 'budget_holder',
      userId,
      organizationId: orgId,
      tenantId,
      deletedAt: null,
    }
    const { em, ctx } = makeHarness({ existingRoles: [existingRole] })
    const updateCommand = commandRegistry.get('customers.entityRoles.update')!

    await expect(
      updateCommand.execute({ id: roleId, userId: candidateUserId, organizationId: orgId, tenantId }, ctx),
    ).rejects.toMatchObject({
      status: 400,
      body: {
        error: 'User not found',
        fieldErrors: { userId: 'User not found' },
      },
    })
    expect(existingRole.userId).toBe(userId)
    expect(em.flush).not.toHaveBeenCalled()
  })
})
