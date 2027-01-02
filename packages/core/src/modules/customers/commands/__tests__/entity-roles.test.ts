/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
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
const secondUserId = '44444444-4444-4444-8444-444444444447'
const thirdUserId = '44444444-4444-4444-8444-444444444448'
const missingUserId = '00000000-0000-4000-8000-000000000000'
const deletedUserId = '44444444-4444-4444-8444-444444444445'
const otherTenantUserId = '44444444-4444-4444-8444-444444444446'
const roleId = '55555555-5555-4555-8555-555555555555'

function makeHarness(overrides?: {
  dictionaryEntries?: Array<{ id: string; tenantId: string; organizationId: string; kind: string; value: string }>
  existingRoles?: Array<Record<string, unknown>>
  flushError?: unknown
  request?: Request | null
  simulateOnUpdateSameMs?: boolean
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
    { id: secondUserId, tenantId, deletedAt: null },
    { id: thirdUserId, tenantId, deletedAt: null },
    { id: deletedUserId, tenantId, deletedAt: new Date('2026-01-01T00:00:00.000Z') },
    { id: otherTenantUserId, tenantId: otherTenantId, deletedAt: null },
  ]
  const dictionaryEntries = overrides?.dictionaryEntries ?? [
    { id: 'dict-1', tenantId, organizationId: orgId, kind: 'customer_role_type', value: 'budget_holder' },
    { id: 'dict-2', tenantId, organizationId: parentOrgId, kind: 'customer_role_type', value: 'inherited_role' },
    { id: 'dict-3', tenantId, organizationId: siblingOrgId, kind: 'customer_role_type', value: 'sibling_only_role' },
    { id: 'dict-5', tenantId, organizationId: orgId, kind: 'person_company_role', value: 'contact_only_role' },
    { id: 'dict-4', tenantId: otherTenantId, organizationId: orgId, kind: 'customer_role_type', value: 'foreign_tenant_role' },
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

  let simulatedOnUpdate = false
  const em = {
    fork: () => em,
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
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
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      if (entity === CustomerEntityRole) {
        const match = roles.find((row) => matchesWhere(row, where))
        if (match) Object.assign(match, data)
      }
      return 1
    }),
    flush: jest.fn(async () => {
      if (overrides?.flushError) throw overrides.flushError
      // Mirror MikroORM: onUpdate only runs when phase 1's entity change is flushed,
      // not on phase 2's clean UnitOfWork flush after nativeUpdate.
      if (overrides?.simulateOnUpdateSameMs && !simulatedOnUpdate) {
        simulatedOnUpdate = true
        for (const role of roles) {
          role.updatedAt = new Date(Date.now())
        }
      }
    }),
  }

  const ctx: CommandRuntimeContext = {
    auth: { sub: userId, tenantId, orgId },
    selectedOrganizationId: orgId,
    organizationIds: [orgId],
    request: overrides?.request ?? null,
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

  it.each(['not_a_role_xyz', 'contact_only_role', 'sibling_only_role', 'foreign_tenant_role', 'BUDGET_HOLDER'])(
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

  it('rejects a stale optimistic-lock header on update with 409 even if the chosen userId matches current (#8869)', async () => {
    const staleVersion = '2026-12-01T10:00:00.000Z'
    const currentVersion = '2026-12-01T10:00:05.000Z'
    const existingRole = {
      id: roleId,
      entityType: 'company',
      entityId,
      roleType: 'budget_holder',
      userId: secondUserId,
      organizationId: orgId,
      tenantId,
      updatedAt: new Date(currentVersion),
      deletedAt: null,
    }
    const { em, ctx } = makeHarness({
      existingRoles: [existingRole],
      request: new Request('http://localhost/api/customers/companies/roles', {
        method: 'PUT',
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: staleVersion },
      }),
    })
    const updateCommand = commandRegistry.get('customers.entityRoles.update')!

    await expect(
      updateCommand.execute({ id: roleId, userId: secondUserId, organizationId: orgId, tenantId }, ctx),
    ).rejects.toMatchObject({
      status: 409,
      body: {
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: currentVersion,
        expectedUpdatedAt: staleVersion,
      },
    })
    expect(existingRole.userId).toBe(secondUserId)
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it('rolls back a stale removal after reassignment with the standard role conflict', async () => {
    const expectedRoleUpdatedAt = '2026-12-01T10:00:00.000Z'
    const currentUpdatedAt = '2026-12-01T10:00:05.000Z'
    const role = {
      id: roleId, entityType: 'company', entityId, roleType: 'budget_holder', userId: secondUserId,
      tenantId, organizationId: orgId, updatedAt: new Date(currentUpdatedAt), deletedAt: null,
    }
    const { em, ctx } = makeHarness({ existingRoles: [role] })
    await expect(commandRegistry.get('customers.entityRoles.delete')!.execute(
      { id: roleId, tenantId, organizationId: orgId, expectedRoleUpdatedAt }, ctx,
    )).rejects.toMatchObject({
      status: 409, body: {
        error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt, expectedUpdatedAt: expectedRoleUpdatedAt,
      },
    })
    expect(em.findOne).toHaveBeenCalledWith(CustomerEntityRole,
      { id: roleId, tenantId, organizationId: orgId, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(role.deletedAt).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, '2026-12-01T10:00:05.000Z'])('keeps parent headers independent of the optional removal version %s', async (expectedRoleUpdatedAt) => {
    const role = {
      id: roleId, entityType: 'company', entityId, roleType: 'budget_holder', userId,
      tenantId, organizationId: orgId, updatedAt: new Date('2026-12-01T10:00:05.000Z'), deletedAt: null,
    }
    const { em, ctx } = makeHarness({
      existingRoles: [role],
      request: new Request('http://localhost/api/customers/companies/roles', {
        method: 'DELETE', headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-11-30T09:00:00.000Z' },
      }),
    })
    await expect(commandRegistry.get('customers.entityRoles.delete')!.execute(
      { id: roleId, tenantId, organizationId: orgId, expectedRoleUpdatedAt }, ctx,
    )).resolves.toEqual({ roleId })
    expect(role.deletedAt).toBeInstanceOf(Date)
    expect(em.commit).toHaveBeenCalledTimes(1)
  })

  it('accepts a fresh optimistic-lock header and advances updatedAt even within the same millisecond (#8869)', async () => {
    const fixedNow = Date.parse('2026-12-01T10:00:00.500Z')
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow)
    try {
      const existingRole = {
        id: roleId,
        entityType: 'company',
        entityId,
        roleType: 'budget_holder',
        userId,
        organizationId: orgId,
        tenantId,
        updatedAt: new Date(fixedNow),
        deletedAt: null,
      }
      const { em, ctx } = makeHarness({
        existingRoles: [existingRole],
        simulateOnUpdateSameMs: true,
        request: new Request('http://localhost/api/customers/companies/roles', {
          method: 'PUT',
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: new Date(fixedNow).toISOString() },
        }),
      })
      const updateCommand = commandRegistry.get('customers.entityRoles.update')!

      await expect(
        updateCommand.execute({ id: roleId, userId: secondUserId, organizationId: orgId, tenantId }, ctx),
      ).resolves.toEqual({ roleId })
      expect(existingRole.userId).toBe(secondUserId)
      expect(existingRole.updatedAt.getTime()).toBe(fixedNow + 1)
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        CustomerEntityRole,
        { id: roleId, tenantId, organizationId: orgId, deletedAt: null },
        { updatedAt: new Date(fixedNow + 1) },
      )
      expect(em.commit).toHaveBeenCalledTimes(1)
    } finally {
      dateNowSpy.mockRestore()
    }
  })

  it('keeps headerless update backward compatible and respects OM_OPTIMISTIC_LOCK=off (#8869)', async () => {
    const prevEnv = process.env.OM_OPTIMISTIC_LOCK
    try {
      const existingRole = {
        id: roleId,
        entityType: 'company',
        entityId,
        roleType: 'budget_holder',
        userId,
        organizationId: orgId,
        tenantId,
        updatedAt: new Date('2026-12-01T10:00:05.000Z'),
        deletedAt: null,
      }
      const updateCommand = commandRegistry.get('customers.entityRoles.update')!

      const headerless = makeHarness({ existingRoles: [existingRole] })
      await expect(
        updateCommand.execute({ id: roleId, userId: secondUserId, organizationId: orgId, tenantId }, headerless.ctx),
      ).resolves.toEqual({ roleId })
      expect(existingRole.userId).toBe(secondUserId)

      process.env.OM_OPTIMISTIC_LOCK = 'off'
      const disabled = makeHarness({
        existingRoles: [existingRole],
        request: new Request('http://localhost/api/customers/companies/roles', {
          method: 'PUT',
          headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-01T10:00:00.000Z' },
        }),
      })
      await expect(
        updateCommand.execute({ id: roleId, userId: thirdUserId, organizationId: orgId, tenantId }, disabled.ctx),
      ).resolves.toEqual({ roleId })
      expect(existingRole.userId).toBe(thirdUserId)
    } finally {
      if (prevEnv === undefined) delete process.env.OM_OPTIMISTIC_LOCK
      else process.env.OM_OPTIMISTIC_LOCK = prevEnv
    }
  })

  it('protects undo and redo against intervening reassignments and soft deletes (#8869)', async () => {
    const t0 = new Date('2026-12-01T10:00:00.000Z')
    const t1 = new Date('2026-12-01T10:00:05.000Z')
    const t2 = new Date('2026-12-01T10:00:10.000Z')
    const existingRole = {
      id: roleId,
      entityType: 'company',
      entityId,
      roleType: 'budget_holder',
      userId: secondUserId,
      organizationId: orgId,
      tenantId,
      updatedAt: t1,
      deletedAt: null as Date | null,
    }
    const updateCommand = commandRegistry.get('customers.entityRoles.update')!
    const makeLogEntry = (beforeUserId: string, beforeUpdatedAt: Date, afterUserId: string, afterUpdatedAt: Date) => ({
      id: 'log-1',
      commandId: 'customers.entityRoles.update',
      commandPayload: {
        undo: {
          before: {
            role: { id: roleId, entityType: 'company', entityId, userId: beforeUserId, roleType: 'budget_holder', organizationId: orgId, tenantId, updatedAt: beforeUpdatedAt.toISOString() },
            entityKind: 'company',
          },
          after: {
            role: { id: roleId, entityType: 'company', entityId, userId: afterUserId, roleType: 'budget_holder', organizationId: orgId, tenantId, updatedAt: afterUpdatedAt.toISOString() },
            entityKind: 'company',
          },
        },
      },
    })

    // Fresh undo succeeds and advances updatedAt.
    const freshUndo = makeHarness({ existingRoles: [existingRole] })
    await updateCommand.undo!({ input: {}, ctx: freshUndo.ctx, logEntry: makeLogEntry(userId, t0, secondUserId, t1) as never })
    expect(existingRole.userId).toBe(userId)
    expect(existingRole.updatedAt.getTime()).toBeGreaterThan(t1.getTime())

    // Fresh redo succeeds after undo and advances updatedAt.
    const afterUndoMs = existingRole.updatedAt.getTime()
    const freshRedo = makeHarness({ existingRoles: [existingRole] })
    await updateCommand.redo!({ input: {}, ctx: freshRedo.ctx, logEntry: makeLogEntry(userId, t0, secondUserId, t1) as never })
    expect(existingRole.userId).toBe(secondUserId)
    expect(existingRole.updatedAt.getTime()).toBeGreaterThan(afterUndoMs)

    // Intervening update (even ABA back to the same userId with newer updatedAt) makes undo 409.
    existingRole.userId = secondUserId
    existingRole.updatedAt = t2
    const staleUndo = makeHarness({ existingRoles: [existingRole] })
    await expect(
      updateCommand.undo!({ input: {}, ctx: staleUndo.ctx, logEntry: makeLogEntry(userId, t0, secondUserId, t1) as never }),
    ).rejects.toMatchObject({
      status: 409,
      body: {
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: t2.toISOString(),
        expectedUpdatedAt: t1.toISOString(),
      },
    })
    expect(existingRole.userId).toBe(secondUserId)

    // Intervening reassignment after undo makes redo 409.
    existingRole.userId = thirdUserId
    const staleRedo = makeHarness({ existingRoles: [existingRole] })
    await expect(
      updateCommand.redo!({ input: {}, ctx: staleRedo.ctx, logEntry: makeLogEntry(userId, t0, secondUserId, t1) as never }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'record_modified', code: 'optimistic_lock_conflict' },
    })
    expect(existingRole.userId).toBe(thirdUserId)

    // Soft-deleted role is skipped cleanly on undo.
    existingRole.deletedAt = t2
    const deletedUndo = makeHarness({ existingRoles: [existingRole] })
    await expect(
      updateCommand.undo!({ input: {}, ctx: deletedUndo.ctx, logEntry: makeLogEntry(userId, t0, secondUserId, t1) as never }),
    ).resolves.toBeUndefined()
    expect(existingRole.userId).toBe(thirdUserId)
  })
})
