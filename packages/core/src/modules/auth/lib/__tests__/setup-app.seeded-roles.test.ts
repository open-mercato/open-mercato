/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { Module } from '@open-mercato/shared/modules/registry'
import { Role, RoleAcl } from '@open-mercato/core/modules/auth/data/entities'
import {
  ensureCustomRoleAcls,
  ensureRoles,
  syncCustomRoleAcls,
  syncDefaultRoleAcls,
} from '../setup-app'
import { createTransactionalEntityManagerDouble } from '../../../../test-utils/transactionalEntityManagerDouble'

type RoleRow = {
  id: string
  name: string
  tenantId: string
  minActiveHolders: number
  seededKey?: string | null
  deletedAt?: Date | null
}

type RoleAclRow = {
  id: string
  role: RoleRow
  tenantId: string
  featuresJson: string[]
  isSuperAdmin: boolean
  deletedAt?: Date | null
}

const tenantId = '55555555-5555-4555-8555-555555555555'

function createInMemoryRoleEm(initialRoles: RoleRow[] = []) {
  const roles: RoleRow[] = initialRoles.map((row) => ({ ...row }))
  const acls: RoleAclRow[] = []
  let seq = 1

  const findOne = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === Role) {
      return roles.find((row) => {
        if (where.deletedAt === null && row.deletedAt != null) return false
        if ('tenantId' in where && row.tenantId !== where.tenantId) return false
        if ('seededKey' in where && (row.seededKey ?? null) !== where.seededKey) return false
        if ('name' in where && row.name !== where.name) return false
        return true
      }) ?? null
    }
    if (entity === RoleAcl) {
      return acls.find((row) => {
        if (where.deletedAt === null && row.deletedAt != null) return false
        const targetRoleId = typeof where.role === 'string' ? where.role : (where.role as { id?: string } | undefined)?.id
        return row.role.id === targetRoleId && row.tenantId === where.tenantId
      }) ?? null
    }
    return null
  })

  const create = jest.fn((entity: unknown, data: Record<string, unknown>) => {
    const id = String(data.id ?? `gen-${seq++}`)
    return { id, ...data }
  })

  const persist = jest.fn(function persist(this: unknown, entity: Record<string, unknown>) {
    if ('minActiveHolders' in entity && 'name' in entity) {
      const row = entity as unknown as RoleRow
      const idx = roles.findIndex((existing) => existing.id === row.id)
      if (idx >= 0) roles[idx] = row
      else roles.push(row)
    } else if ('featuresJson' in entity) {
      const row = entity as unknown as RoleAclRow
      const idx = acls.findIndex((existing) => existing.role.id === row.role.id && existing.tenantId === row.tenantId)
      if (idx >= 0) acls[idx] = row
      else acls.push(row)
    }
    return this
  })

  const em = createTransactionalEntityManagerDouble({
    findOne,
    find: jest.fn(async () => []),
    create,
    persist,
    flush: jest.fn(async () => undefined),
  }) as unknown as EntityManager

  return { em, roles, acls, findOne }
}

const modules: Module[] = [
  {
    id: 'warranty_claims',
    setup: {
      defaultRoleFeatures: {
        admin: ['warranty_claims.*'],
        owner: ['warranty_claims.claim.delete'],
        employee: ['warranty_claims.claim.view'],
      },
    },
  },
  {
    id: 'communication_channels',
    setup: {
      defaultRoleFeatures: {
        manager: ['communication_channels.manage'],
      },
    },
  },
]

describe('seeded-role binding in auth setup-app (#13885)', () => {
  it('stamps seededKey on roles created by ensureRoles and deduplicates case variants', async () => {
    const { em, roles } = createInMemoryRoleEm()

    await ensureRoles(em, { tenantId, roleNames: ['operator', 'Operator', 'supervisor'] })

    expect(roles).toHaveLength(2)
    expect(roles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'operator', tenantId, seededKey: 'operator' }),
        expect.objectContaining({ name: 'supervisor', tenantId, seededKey: 'supervisor' }),
      ]),
    )
  })

  it('does not adopt a pre-existing unseeded custom role with the same name during ensureRoles', async () => {
    const unseededOwner: RoleRow = {
      id: 'role-custom-owner',
      name: 'owner',
      tenantId,
      minActiveHolders: 0,
      seededKey: null,
      deletedAt: null,
    }
    const { em, roles } = createInMemoryRoleEm([unseededOwner])

    await ensureRoles(em, { tenantId, roleNames: ['owner', 'supervisor'] })

    const ownerRow = roles.find((row) => row.id === 'role-custom-owner')
    expect(ownerRow?.seededKey).toBeNull()
    expect(roles.filter((row) => row.name === 'owner')).toHaveLength(1)
    expect(roles.find((row) => row.name === 'supervisor')).toMatchObject({ seededKey: 'supervisor' })
  })

  it('does not create a duplicate role when a seeded role was renamed', async () => {
    const renamedSeededEmployee: RoleRow = {
      id: 'role-seeded-emp',
      name: 'Staff Member',
      tenantId,
      minActiveHolders: 0,
      seededKey: 'employee',
      deletedAt: null,
    }
    const { em, roles } = createInMemoryRoleEm([renamedSeededEmployee])

    await ensureRoles(em, { tenantId, roleNames: ['employee'] })

    expect(roles).toHaveLength(1)
    expect(roles[0]).toMatchObject({ id: 'role-seeded-emp', name: 'Staff Member', seededKey: 'employee' })
  })

  it('never writes default features into unseeded custom roles named owner, manager, or employee', async () => {
    const seededAdmin: RoleRow = {
      id: 'role-seeded-admin',
      name: 'admin',
      tenantId,
      minActiveHolders: 1,
      seededKey: 'admin',
      deletedAt: null,
    }
    const customOwner: RoleRow = {
      id: 'role-custom-owner',
      name: 'owner',
      tenantId,
      minActiveHolders: 0,
      seededKey: null,
      deletedAt: null,
    }
    const customManager: RoleRow = {
      id: 'role-custom-manager',
      name: 'manager',
      tenantId,
      minActiveHolders: 0,
      seededKey: null,
      deletedAt: null,
    }
    const customEmployee: RoleRow = {
      id: 'role-custom-employee',
      name: 'employee',
      tenantId,
      minActiveHolders: 0,
      seededKey: null,
      deletedAt: null,
    }
    const { em, acls } = createInMemoryRoleEm([seededAdmin, customOwner, customManager, customEmployee])

    const defaultModified = await syncDefaultRoleAcls(em, tenantId, modules)
    const customModified = await syncCustomRoleAcls(em, tenantId, modules)

    expect(defaultModified).toBe(true)
    expect(customModified).toBe(false)
    expect(acls).toHaveLength(1)
    expect(acls[0]).toMatchObject({
      role: expect.objectContaining({ id: 'role-seeded-admin' }),
      featuresJson: ['warranty_claims.*'],
    })
    expect(acls.find((row) => row.role.id === 'role-custom-owner')).toBeUndefined()
    expect(acls.find((row) => row.role.id === 'role-custom-manager')).toBeUndefined()
    expect(acls.find((row) => row.role.id === 'role-custom-employee')).toBeUndefined()
  })

  it('syncs declared features to seeded roles by seededKey even when renamed', async () => {
    const renamedSeededOwner: RoleRow = {
      id: 'role-seeded-owner',
      name: 'Warranty Owner Display Name',
      tenantId,
      minActiveHolders: 0,
      seededKey: 'owner',
      deletedAt: null,
    }
    const { em, acls } = createInMemoryRoleEm([renamedSeededOwner])

    await ensureCustomRoleAcls(em, tenantId, modules)

    expect(acls).toHaveLength(1)
    expect(acls[0]).toMatchObject({
      role: expect.objectContaining({ id: 'role-seeded-owner' }),
      featuresJson: ['warranty_claims.claim.delete'],
    })
  })

  it('trims seeded role names and sets minActiveHolders=1 for case/whitespace admin variants', async () => {
    const { em, roles } = createInMemoryRoleEm()

    await ensureRoles(em, { tenantId, roleNames: ['  Admin  ', '  Operator  '] })

    expect(roles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Admin', tenantId, seededKey: 'admin', minActiveHolders: 1 }),
        expect.objectContaining({ name: 'Operator', tenantId, seededKey: 'operator', minActiveHolders: 0 }),
      ]),
    )
  })

  it('short-circuits seeded role lookups when tenantId normalizes to null', async () => {
    const { em, findOne } = createInMemoryRoleEm()

    await expect(syncDefaultRoleAcls(em, '   ', modules)).resolves.toBe(false)
    await expect(syncCustomRoleAcls(em, '', modules)).resolves.toBe(false)
    expect(findOne).not.toHaveBeenCalled()
  })
})
