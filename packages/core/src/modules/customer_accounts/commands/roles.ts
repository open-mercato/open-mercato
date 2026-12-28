import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { assertFound, badRequest, conflict } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { CustomerRole, CustomerRoleAcl, CustomerUserRole } from '../data/entities'
import { adminRecordSchema, adminRoleUpdateCommandSchema, createRoleSchema } from '../data/validators'
import { emitCustomerAccountsEvent } from '../events'
import { findRoleForUpdate, nextRoleVersion } from '../lib/customerRoleLock'
import { adminLog, requireAdminScope, type AdminMutationResult } from './admin'

const createRole: CommandHandler<unknown, AdminMutationResult> = {
  id: 'customer_accounts.role.create',
  isUndoable: false,
  async execute(input, ctx) {
    const data = createRoleSchema.parse(input)
    const { scope, em, translate } = await requireAdminScope(ctx, 'customer_accounts.roles.manage')
    const existing = await findOneWithDecryption(em, CustomerRole, {
      tenantId: scope.tenantId, slug: data.slug, deletedAt: null,
    }, undefined, scope)
    if (existing) throw conflict(translate('customer_accounts.admin.errors.duplicateRoleSlug', 'A role with this slug already exists'))

    const role = em.create(CustomerRole, {
      ...scope,
      name: data.name,
      slug: data.slug,
      description: data.description || null,
      isDefault: data.isDefault ?? false,
      customerAssignable: data.customerAssignable ?? false,
      isSystem: false,
      createdAt: new Date(),
    })
    em.persist(role)
    em.persist(em.create(CustomerRoleAcl, {
      role, tenantId: scope.tenantId, featuresJson: [], isPortalAdmin: false, createdAt: new Date(),
    }))
    await em.flush()

    void emitCustomerAccountsEvent('customer_accounts.role.created', {
      id: role.id, name: role.name, slug: role.slug, ...scope,
    }, organizationEventScope(scope)).catch(() => undefined)

    return {
      id: role.id,
      response: {
        role: {
          id: role.id,
          name: role.name,
          slug: role.slug,
          description: role.description || null,
          isDefault: role.isDefault,
          isSystem: role.isSystem,
          customerAssignable: role.customerAssignable,
          createdAt: role.createdAt,
          updatedAt: role.updatedAt ?? role.createdAt,
        },
      },
    }
  },
  buildLog: adminLog('customer_accounts.role', 'customer_accounts.actions.createRole'),
}

const updateRole: CommandHandler<unknown, AdminMutationResult> = {
  id: 'customer_accounts.role.update',
  isUndoable: false,
  async execute(input, ctx) {
    const { id, ...data } = adminRoleUpdateCommandSchema.parse(input)
    const { scope, em, translate } = await requireAdminScope(ctx, 'customer_accounts.roles.manage', id)
    const { name, updatedAt } = await em.transactional(async (tx) => {
      const role = assertFound(await findRoleForUpdate(tx, id, scope), translate('customer_accounts.admin.roleDetail.error.notFound', 'Role not found'))
      if (role.isSystem && data.name !== undefined && data.name !== role.name) {
        throw badRequest(translate('customer_accounts.admin.errors.systemRoleName', 'Cannot change name of a system role'))
      }
      const current = role.updatedAt ?? role.createdAt ?? null
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'customer_accounts.role', resourceId: id, current, request: ctx.request,
      })
      const updatedAt = nextRoleVersion(current)
      await tx.nativeUpdate(CustomerRole, { ...scope, id }, { ...data, updatedAt })
      return { name: data.name ?? role.name, updatedAt }
    })

    void emitCustomerAccountsEvent('customer_accounts.role.updated', {
      id, name, ...scope,
    }, organizationEventScope(scope)).catch(() => undefined)
    return { id, response: { updatedAt: updatedAt.toISOString() } }
  },
  buildLog: adminLog('customer_accounts.role', 'customer_accounts.actions.updateRole'),
}

const deleteRole: CommandHandler<unknown, AdminMutationResult> = {
  id: 'customer_accounts.role.delete',
  isUndoable: false,
  async execute(input, ctx) {
    const { id } = adminRecordSchema.parse(input)
    const { scope, em, translate } = await requireAdminScope(ctx, 'customer_accounts.roles.manage', id)
    const role = await em.transactional(async (tx) => {
      const role = assertFound(await findRoleForUpdate(tx, id, scope), translate('customer_accounts.admin.roleDetail.error.notFound', 'Role not found'))
      if (role.isDefault) {
        throw badRequest(translate('customer_accounts.admin.roles.error.deleteDefault', 'Cannot delete the default role. Set another role as default first.'))
      }
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'customer_accounts.role', resourceId: id, current: role.updatedAt ?? role.createdAt ?? null, request: ctx.request,
      })
      const count = await tx.count(CustomerUserRole, { role: id, deletedAt: null })
      if (count > 0) {
        throw badRequest(translate('customer_accounts.admin.roles.error.deleteAssigned', 'Cannot delete role with {count} assigned user(s). Reassign users first.', { count }))
      }
      const deletedAt = new Date()
      await tx.nativeUpdate(CustomerRole, { id, ...scope }, { deletedAt })
      await tx.nativeUpdate(CustomerRoleAcl, { role: id, tenantId: scope.tenantId }, { deletedAt })
      return role
    })

    void emitCustomerAccountsEvent('customer_accounts.role.deleted', {
      id, name: role.name, slug: role.slug, ...scope,
    }, organizationEventScope(scope)).catch(() => undefined)
    return { id }
  },
  buildLog: adminLog('customer_accounts.role', 'customer_accounts.actions.deleteRole'),
}

registerCommand(createRole)
registerCommand(updateRole)
registerCommand(deleteRole)
