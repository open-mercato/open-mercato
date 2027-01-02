jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    auth: {
      user: 'auth:user',
      role: 'auth:role',
    },
    directory: {
      organization: 'directory:organization',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, string>) => {
      const template = fallback ?? _key
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, name: string) => params[name] ?? match)
    },
  }),
}))

import '@open-mercato/core/modules/auth/commands/roles'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Role as RoleEntity, RoleAcl } from '@open-mercato/core/modules/auth/data/entities'
import type { Role } from '@open-mercato/core/modules/auth/data/entities'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'

const roleId = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'

type ActorAcl = { isSuperAdmin: boolean; features: string[]; organizations: string[] | null }
type TargetAcl = { featuresJson: string[]; isSuperAdmin: boolean; organizationsJson: string[] | null }

const limitedActor: ActorAcl = { isSuperAdmin: false, features: ['auth.roles.manage', 'auth.acl.manage'], organizations: null }
const salesActor: ActorAcl = { isSuperAdmin: false, features: ['auth.roles.manage', 'auth.acl.manage', 'sales.*'], organizations: null }
const superAdminActor: ActorAcl = { isSuperAdmin: true, features: [], organizations: null }
const salesRoleAcl: TargetAcl = { featuresJson: ['sales.*'], isSuperAdmin: false, organizationsJson: null }

function getHandler<TInput>(id: string) {
  const handler = commandRegistry.get<TInput, unknown>(id) as CommandHandler<TInput, Role>
  expect(handler).toBeDefined()
  return handler
}

type FixtureOptions = { roleName?: string; actorAclByOrganization?: Record<string, ActorAcl> }

function makeFixture(actor: ActorAcl, targetAcl: TargetAcl | null, options: FixtureOptions = {}) {
  const role = { id: roleId, name: options.roleName ?? 'Sales lead', tenantId, deletedAt: null } as unknown as Role
  const deleteOrmEntity = jest.fn(async () => role)
  const updateOrmEntity = jest.fn(async (opts: Parameters<DataEngine['updateOrmEntity']>[0]) => {
    const entity = { ...role } as Role
    await (opts.apply as (current: Role) => Promise<void> | void)(entity)
    return entity
  })
  const dataEngine = { deleteOrmEntity, updateOrmEntity, markOrmEntityChange: jest.fn() }
  const em = {
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === RoleEntity) return role
      if (entity === RoleAcl) return targetAcl ? { id: 'acl-1', role, tenantId, ...targetAcl } : null
      return null
    }),
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    nativeDelete: jest.fn(async () => 0),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
  }
  const loadAcl = jest.fn(async (_userId: string, scope: { organizationId: string | null }) => (
    (scope.organizationId && options.actorAclByOrganization?.[scope.organizationId]) || actor
  ))
  const container = {
    resolve: (token: string) => {
      switch (token) {
        case 'rbacService':
          return { loadAcl }
        case 'dataEngine':
          return dataEngine
        case 'em':
          return em
        default:
          throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }
  const ctx = {
    container,
    auth: { sub: 'actor-1', tenantId, orgId: null, isSuperAdmin: actor.isSuperAdmin },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
    request: undefined,
  } as unknown as CommandRuntimeContext
  return { ctx, em, dataEngine }
}

const deleteInput = { body: { id: roleId }, query: {} }

describe('auth.roles.delete grant ceiling', () => {
  const handler = () => getHandler<typeof deleteInput>('auth.roles.delete')

  it('refuses to delete a role holding features the actor cannot grant', async () => {
    const { ctx, em, dataEngine } = makeFixture(limitedActor, salesRoleAcl)

    await expect(handler().execute(deleteInput, ctx))
      .rejects.toMatchObject<Partial<CrudHttpError>>({
        status: 403,
        body: { error: 'Cannot grant feature wildcard sales.*.' },
      })

    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(dataEngine.deleteOrmEntity).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it('refuses to delete a super admin role for a non super admin actor', async () => {
    const { ctx, dataEngine } = makeFixture(salesActor, { featuresJson: [], isSuperAdmin: true, organizationsJson: null })

    await expect(handler().execute(deleteInput, ctx))
      .rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(dataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'an actor covering the role features via wildcard', actor: salesActor, acl: salesRoleAcl },
    { label: 'a super admin actor', actor: superAdminActor, acl: salesRoleAcl },
    { label: 'a limited actor when the role has no ACL', actor: limitedActor, acl: null },
  ])('deletes the role for $label', async ({ actor, acl }) => {
    const { ctx, em, dataEngine } = makeFixture(actor, acl)

    await handler().execute(deleteInput, ctx)

    expect(em.nativeDelete).toHaveBeenCalledWith(RoleAcl, { role: roleId })
    expect(dataEngine.deleteOrmEntity).toHaveBeenCalled()
  })

  it('refuses to delete a role whose features the actor lacks in one of its organizations', async () => {
    const actor = { ...salesActor, organizations: ['org-1', 'org-2'] }
    const { ctx, dataEngine } = makeFixture(
      actor,
      { ...salesRoleAcl, organizationsJson: ['org-1', 'org-2'] },
      { actorAclByOrganization: { 'org-2': { ...limitedActor, organizations: ['org-1', 'org-2'] } } },
    )

    await expect(handler().execute(deleteInput, ctx))
      .rejects.toMatchObject<Partial<CrudHttpError>>({ status: 403 })

    expect(dataEngine.deleteOrmEntity).not.toHaveBeenCalled()
  })

  it.each(['principal:workflow', 'agent:support'])('lets a super admin delete the execution principal role %s', async (roleName) => {
    const { ctx, dataEngine } = makeFixture(superAdminActor, salesRoleAcl, { roleName })

    await handler().execute(deleteInput, ctx)

    expect(dataEngine.deleteOrmEntity).toHaveBeenCalled()
  })
})

describe('auth.roles.update rename grant ceiling', () => {
  const handler = () => getHandler<Record<string, unknown>>('auth.roles.update')

  it('refuses to rename a role holding features the actor cannot grant', async () => {
    const { ctx, dataEngine } = makeFixture(limitedActor, salesRoleAcl)

    await expect(handler().execute({ id: roleId, name: 'Renamed' }, ctx))
      .rejects.toMatchObject<Partial<CrudHttpError>>({
        status: 403,
        body: { error: 'Cannot grant feature wildcard sales.*.' },
      })

    expect(dataEngine.updateOrmEntity).not.toHaveBeenCalled()
  })

  it('renames the role when the actor covers its features', async () => {
    const { ctx, dataEngine } = makeFixture(salesActor, salesRoleAcl)

    const result = await handler().execute({ id: roleId, name: 'Renamed' }, ctx)

    expect(result).toMatchObject({ id: roleId, name: 'Renamed' })
    expect(dataEngine.updateOrmEntity).toHaveBeenCalled()
  })

  it('lets a super admin rename a role away from an execution principal prefix', async () => {
    const { ctx } = makeFixture(superAdminActor, salesRoleAcl, { roleName: 'principal:workflow' })

    await expect(handler().execute({ id: roleId, name: 'Renamed' }, ctx)).resolves.toMatchObject({ name: 'Renamed' })
  })

  it('lets a limited actor save a stronger role when the name is unchanged', async () => {
    const { ctx, dataEngine } = makeFixture(limitedActor, salesRoleAcl)

    await handler().execute({ id: roleId, name: 'Sales lead' }, ctx)

    expect(dataEngine.updateOrmEntity).toHaveBeenCalled()
  })
})
