import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { assertFound, badRequest, conflict, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerRole, CustomerUser, CustomerUserRole } from '../data/entities'
import { adminCreateUserSchema, adminRecordSchema, adminUserUpdateCommandSchema } from '../data/validators'
import { emitCustomerAccountsEvent } from '../events'
import { isCustomerEntityRegistered, isOwnedCompanyEntity, isOwnedPersonEntity } from '../lib/customerEntityOwnership'
import { dispatchUserDeletionCleanup, erasedEmailForCustomerUser } from '../lib/deletionCleanup'
import type { CustomerRbacService } from '../services/customerRbacService'
import type { CustomerSessionService } from '../services/customerSessionService'
import type { CustomerUserService } from '../services/customerUserService'
import { adminLog, requireAdminScope, type AdminMutationResult, type AdminScope } from './admin'

async function lockRoles(tx: EntityManager, scope: AdminScope, roleIds?: string[]) {
  if (!roleIds?.length) return []
  const roles = await findWithDecryption(
    tx, CustomerRole, { ...scope, id: { $in: roleIds }, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } }, scope,
  )
  if (roles.length !== roleIds.length) {
    const { translate } = await resolveTranslations()
    const found = new Set(roles.map((role) => role.id))
    const id = roleIds.find((roleId) => !found.has(roleId))
    if (!id) throw badRequest(translate('customer_accounts.admin.errors.validationFailed', 'Validation failed'))
    throw badRequest(translate('customer_accounts.admin.errors.missingRole', 'Role {id} not found', { id }))
  }
  return roles
}

function assignRoles(tx: EntityManager, user: CustomerUser, roles: CustomerRole[]) {
  for (const role of roles) {
    tx.persist(tx.create(CustomerUserRole, { user, role, createdAt: new Date() }))
  }
}

function nextUserVersion(current: Date | null): Date {
  return new Date(Math.max(Date.now(), current ? current.getTime() + 1 : 0))
}

async function loadUser(em: EntityManager, ctx: CommandRuntimeContext, id: string, scope: AdminScope, forUpdate = false) {
  const { translate } = await resolveTranslations()
  const user = assertFound(await findOneWithDecryption(
    em, CustomerUser, { ...scope, id, deletedAt: null },
    forUpdate ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : undefined,
    scope,
  ), translate('customer_accounts.admin.detail.error.notFound', 'User not found'))
  await enforceCommandOptimisticLockWithGuards(ctx.container, {
    resourceKind: 'customer_accounts.user', resourceId: id, current: user.updatedAt ?? user.createdAt ?? null, request: ctx.request,
  })
  return user
}

const createUser: CommandHandler<unknown, AdminMutationResult> = {
  id: 'customer_accounts.user.create',
  isUndoable: false,
  async execute(input, ctx) {
    const data = adminCreateUserSchema.parse(input)
    const { scope, actorId, em, translate } = await requireAdminScope(ctx, 'customer_accounts.manage')
    if (data.organizationId && data.organizationId !== scope.organizationId) {
      throw forbidden(translate('customer_accounts.admin.errors.insufficientPermissions', 'Insufficient permissions'))
    }
    const service = ctx.container.resolve<CustomerUserService>('customerUserService')
    if (await service.findByEmail(data.email, scope.tenantId)) {
      throw conflict(translate('customer_accounts.admin.errors.duplicateEmail', 'A user with this email already exists'))
    }
    if (data.customerEntityId && !await isOwnedCompanyEntity(em, data.customerEntityId, scope)) {
      throw badRequest(translate('customer_accounts.admin.errors.companyNotFound', 'Company not found'))
    }

    const user = await em.transactional(async (tx) => {
      const roles = await lockRoles(tx, scope, data.roleIds)
      const user = await service.createUser(data.email, data.password, data.displayName, scope)
      user.emailVerifiedAt = new Date()
      if (data.customerEntityId) user.customerEntityId = data.customerEntityId
      tx.persist(user)
      assignRoles(tx, user, roles)
      return user
    })

    void emitCustomerAccountsEvent('customer_accounts.user.created', {
      id: user.id, email: user.email, ...scope, createdBy: actorId,
    }).catch(() => undefined)
    return { id: user.id, response: { user: { id: user.id, email: user.email, displayName: user.displayName } } }
  },
  buildLog: adminLog('customer_accounts.user', 'customer_accounts.actions.createUser'),
}

const updateUser: CommandHandler<unknown, AdminMutationResult> = {
  id: 'customer_accounts.user.update',
  isUndoable: false,
  async execute(input, ctx) {
    const { id, customerEntityId, personEntityId, roleIds, displayName, isActive, lockedUntil } = adminUserUpdateCommandSchema.parse(input)
    const { scope, actorId, em, translate } = await requireAdminScope(ctx, 'customer_accounts.manage', id)
    const { email, updatedAt } = await em.transactional(async (tx) => {
      const user = await loadUser(tx, ctx, id, scope, true)
      const currentVersion = user.updatedAt ?? user.createdAt ?? null
      if (customerEntityId && !await isOwnedCompanyEntity(tx, customerEntityId, scope)
        && (customerEntityId !== user.customerEntityId || await isCustomerEntityRegistered(tx))) {
        throw badRequest(translate('customer_accounts.admin.errors.companyNotFound', 'Company not found'))
      }
      if (personEntityId && !await isOwnedPersonEntity(tx, personEntityId, scope)
        && (personEntityId !== user.personEntityId || await isCustomerEntityRegistered(tx))) {
        throw badRequest(translate('customer_accounts.admin.errors.personNotFound', 'Person not found'))
      }
      const roles = await lockRoles(tx, scope, roleIds)
      if (displayName !== undefined) {
        user.displayName = displayName
        await tx.flush()
      }

      const updatedAt = nextUserVersion(currentVersion)
      const updates: Record<string, unknown> = { updatedAt }
      if (isActive !== undefined) updates.isActive = isActive
      if (lockedUntil !== undefined) {
        const nextLockedUntil = lockedUntil ? new Date(lockedUntil) : null
        updates.lockedUntil = nextLockedUntil
        if (!nextLockedUntil || nextLockedUntil.getTime() <= Date.now()) {
          updates.failedLoginAttempts = 0
        }
      }
      if (personEntityId !== undefined && personEntityId !== user.personEntityId) updates.personEntityId = personEntityId
      if (customerEntityId !== undefined && customerEntityId !== user.customerEntityId) updates.customerEntityId = customerEntityId
      await tx.nativeUpdate(CustomerUser, { ...scope, id }, updates)

      if (isActive === false) {
        await ctx.container.resolve<CustomerSessionService>('customerSessionService').revokeAllUserSessions(id, tx)
      }

      if (roleIds !== undefined) {
        await tx.nativeDelete(CustomerUserRole, { user: id })
        assignRoles(tx, user, roles)
        await tx.flush()
      }
      return { email: user.email, updatedAt }
    })

    if (roleIds !== undefined || isActive === false) {
      await ctx.container.resolve<CustomerRbacService>('customerRbacService')?.invalidateUserCache(id, scope.tenantId)
    }
    void emitCustomerAccountsEvent('customer_accounts.user.updated', {
      id, recipientUserId: id, email, ...scope, updatedBy: actorId,
    }, organizationEventScope(scope)).catch(() => undefined)
    return { id, response: { updatedAt: updatedAt.toISOString() } }
  },
  buildLog: adminLog('customer_accounts.user', 'customer_accounts.actions.updateUser'),
}

const deleteUser: CommandHandler<unknown, AdminMutationResult> = {
  id: 'customer_accounts.user.delete',
  isUndoable: false,
  async execute(input, ctx) {
    const { id } = adminRecordSchema.parse(input)
    const { scope, actorId, em } = await requireAdminScope(ctx, 'customer_accounts.manage', id)
    const activeUser = await findOneWithDecryption(
      em,
      CustomerUser,
      { ...scope, id, deletedAt: null },
      undefined,
      scope,
    )

    if (activeUser) {
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'customer_accounts.user',
        resourceId: id,
        current: activeUser.updatedAt ?? activeUser.createdAt ?? null,
        request: ctx.request,
      })
      await ctx.container.resolve<CustomerUserService>('customerUserService').softDelete(id, scope, {
        deletedBy: actorId,
      })
      await ctx.container.resolve<CustomerSessionService>('customerSessionService').revokeAllUserSessions(id)
      await ctx.container.resolve<CustomerRbacService>('customerRbacService')?.invalidateUserCache(id)

      await dispatchUserDeletionCleanup(
        em,
        {
          id,
          email: activeUser.email,
          ...scope,
          deletedBy: actorId,
        },
        { rethrowOnError: true },
      )
      return { id }
    }

    const { translate } = await resolveTranslations()
    const pendingUser = assertFound(
      await findOneWithDecryption(
        em,
        CustomerUser,
        { ...scope, id, deletedAt: { $ne: null }, deletionCleanupPendingAt: { $ne: null } },
        undefined,
        scope,
      ),
      translate('customer_accounts.admin.detail.error.notFound', 'User not found'),
    )
    await ctx.container.resolve<CustomerSessionService>('customerSessionService').revokeAllUserSessions(id)
    await ctx.container.resolve<CustomerRbacService>('customerRbacService')?.invalidateUserCache(id)

    await dispatchUserDeletionCleanup(
      em,
      {
        id,
        email: erasedEmailForCustomerUser(id),
        ...scope,
        deletedBy: pendingUser.deletionCleanupDeletedBy ?? actorId,
        attempts: pendingUser.deletionCleanupAttempts,
      },
      { rethrowOnError: true },
    )
    return { id }
  },
  buildLog: adminLog('customer_accounts.user', 'customer_accounts.actions.deleteUser'),
}

registerCommand(createUser)
registerCommand(updateUser)
registerCommand(deleteUser)
