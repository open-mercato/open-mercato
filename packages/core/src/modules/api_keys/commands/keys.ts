import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createApiKey, deleteApiKey } from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, badRequest, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import { Role, Session, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { assertActorCanGrantRoles } from '@open-mercato/core/modules/auth/lib/grantChecks'
import { ApiKey } from '../data/entities'
import {
  buildApiKeyAuditSnapshot,
  loadApiKeyAuditSnapshots,
  type ApiKeyAuditSnapshot,
  type ApiKeyRoleRef,
} from '../lib/auditSnapshot'
import { MCP_TRANSPORT_KEY_NAME } from '../lib/mcpTransportKey'

type DeleteApiKeyInput = {
  id: string
}

export type CreateApiKeyCommandInput = {
  name: string
  description?: string | null
  tenantId: string | null
  organizationId: string | null
  roleIds: string[]
  expiresAt?: Date | null
}

export type CreateApiKeyCommandResult = {
  id: string
  name: string
  keyPrefix: string
  secret: string
  tenantId: string | null
  organizationId: string | null
  roles: ApiKeyRoleRef[]
}

export type CreatePersonalApiKeyCommandInput = {
  name: string
  description?: string | null
  organizationId: string | null
  roleIds: string[]
  expiresAt?: Date | null
}

export const createApiKeyCommand: CommandHandler<CreateApiKeyCommandInput, CreateApiKeyCommandResult> = {
  id: 'api_keys.keys.create',
  isUndoable: false,
  async execute(input, ctx) {
    const { translate } = await resolveTranslations()
    const em = ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
    const rbacService = ctx.container.resolve('rbacService') as RbacService
    let lockedRoles: Role[] = []
    const { record, secret } = await createApiKey(em, {
      name: input.name,
      description: input.description ?? null,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      roles: input.roleIds,
      expiresAt: input.expiresAt ?? null,
      createdBy: ctx.auth?.sub ?? null,
    }, {
      rbac: rbacService,
      authorizeRoles: async (roleIds) => {
        const roleTenantId = input.tenantId ?? ctx.auth?.tenantId ?? null
        lockedRoles = roleIds.length
          ? await findWithDecryption(
              em,
              Role,
              { id: { $in: [...roleIds] }, deletedAt: null },
              { orderBy: { id: 'ASC' }, refresh: true },
              { tenantId: roleTenantId, organizationId: null },
            )
          : []
        if (lockedRoles.length !== roleIds.length) {
          throw new CrudHttpError(400, {
            error: translate('api_keys.errors.roleNotFound', 'Role {identifier} not found', {
              identifier: roleIds.join(', '),
            }),
          })
        }
        const wrongTenantRole = lockedRoles.find((role) => (
          role.tenantId !== null
          && String(role.tenantId) !== roleTenantId
        ))
        if (wrongTenantRole) {
          throw new CrudHttpError(400, {
            error: translate('api_keys.errors.roleWrongTenant', 'Role {role} belongs to another tenant', {
              role: wrongTenantRole.name ?? String(wrongTenantRole.id),
            }),
          })
        }
        await assertActorCanGrantRoles({
          em,
          rbacService,
          actorUserId: ctx.auth?.sub,
          tenantId: roleTenantId,
          organizationId: ctx.auth?.orgId ?? null,
          roles: lockedRoles,
        })
      },
    })
    return {
      id: String(record.id),
      name: record.name,
      keyPrefix: record.keyPrefix,
      secret,
      tenantId: record.tenantId ?? null,
      organizationId: record.organizationId ?? null,
      roles: lockedRoles.map((role) => ({ id: String(role.id), name: role.name ?? null })),
    }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('api_keys.list.success.created', 'API key created'),
      resourceKind: 'api_keys.key',
      resourceId: result.id,
      tenantId: input.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input.organizationId,
      snapshotAfter: buildApiKeyAuditSnapshot({ ...result, expiresAt: input.expiresAt }, result.roles),
    }
  },
}

/**
 * Creates a key that acts as the signed-in user: it carries that user's own roles and is revoked
 * when the user's password changes. `api_keys.keys.create` issues organization keys instead.
 */
export const createPersonalApiKeyCommand: CommandHandler<CreatePersonalApiKeyCommandInput, CreateApiKeyCommandResult> = {
  id: 'api_keys.personal_keys.create',
  isUndoable: false,
  atomicWrite: true,
  async execute(input, ctx) {
    const { translate } = await resolveTranslations()
    const ownerId = ctx.auth?.sub
    const tenantId = ctx.auth?.tenantId
    const sessionId = ctx.auth?.sid
    if (!ownerId || !tenantId || ctx.auth?.isApiKey) {
      throw forbidden(translate('api_keys.errors.forbidden', 'Forbidden'))
    }
    if (input.name.trim() === MCP_TRANSPORT_KEY_NAME) {
      throw badRequest(translate('api_keys.errors.reservedName', 'This name is reserved. Choose another name.'))
    }
    const em = ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
    let roles: ApiKeyRoleRef[] = []
    const { record, secret } = await createApiKey(em, {
      name: input.name,
      description: input.description ?? null,
      tenantId,
      organizationId: input.organizationId,
      roles: input.roleIds,
      expiresAt: input.expiresAt ?? null,
      createdBy: ownerId,
      sessionUserId: ownerId,
    }, {
      rbac: ctx.container.resolve('rbacService') as RbacService,
      authorizeRoles: async (roleIds) => {
        const links = roleIds.length
          ? await findWithDecryption(
              em,
              UserRole,
              { user: ownerId, deletedAt: null, role: { id: { $in: [...roleIds] }, tenantId, deletedAt: null } },
              { populate: ['role'], refresh: true },
              { tenantId, organizationId: null },
            )
          : []
        const ownRoles = new Map(links.map((link) => [String(link.role.id), link.role.name ?? null]))
        if (roleIds.some((id) => !ownRoles.has(id))) {
          throw forbidden(translate('api_keys.errors.forbidden', 'Forbidden'))
        }
        roles = roleIds.map((id) => ({ id, name: ownRoles.get(id) ?? null }))
        if (!sessionId) return
        // A password change deletes the session before it revokes the user's keys, so holding the
        // session row keeps a key from being added in between.
        const session = await findOneWithDecryption(
          em,
          Session,
          { id: sessionId, user: ownerId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
          { tenantId, organizationId: null },
        )
        if (!session) {
          throw new CrudHttpError(401, {
            error: translate('api_keys.errors.sessionEnded', 'Your session has ended. Sign in again.'),
          })
        }
      },
    })
    return {
      id: String(record.id),
      name: record.name,
      keyPrefix: record.keyPrefix,
      secret,
      tenantId: record.tenantId ?? null,
      organizationId: record.organizationId ?? null,
      roles,
    }
  },
  buildLog: async ({ input, result, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('api_keys.audit.personalKeyCreated', 'Personal API key created'),
      resourceKind: 'api_keys.key',
      resourceId: result.id,
      relatedResourceKind: 'auth.user',
      relatedResourceId: ctx.auth?.sub ?? null,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
      snapshotAfter: buildApiKeyAuditSnapshot({ ...result, expiresAt: input.expiresAt }, result.roles),
    }
  },
}

export const deleteApiKeyCommand: CommandHandler<DeleteApiKeyInput, { id: string }> = {
  id: 'api_keys.keys.delete',
  isUndoable: false,
  async prepare(input, ctx) {
    const tenantId = ctx.auth?.tenantId ?? null
    if (!tenantId) return null
    const em = ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
    const keys = await findWithDecryption(
      em,
      ApiKey,
      { id: input.id, tenantId, deletedAt: null },
      {},
      { tenantId, organizationId: null },
    )
    const [before] = await loadApiKeyAuditSnapshots(em, keys)
    return before ? { before } : null
  },
  async execute(input, ctx) {
    const { translate } = await resolveTranslations()
    const tenantId = ctx.auth?.tenantId ?? null
    if (!tenantId) {
      throw new CrudHttpError(400, {
        error: translate('api_keys.errors.tenantRequired', 'Tenant context required'),
      })
    }
    const em = ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
    const isSuperAdmin = await resolveIsSuperAdmin(ctx)
    const allowedOrganizationIds = ctx.organizationScope?.allowedIds ?? null
    let rbac: RbacService | undefined
    try {
      rbac = ctx.container.resolve('rbacService') as RbacService
    } catch {
      rbac = undefined
    }
    const deleted = await deleteApiKey(em, input.id, {
      rbac,
      authorize: async (record) => {
        if (
          record.tenantId !== tenantId
          || !isOrganizationAccessAllowed({
            isSuperAdmin,
            allowedOrganizationIds,
            targetOrganizationId: record.organizationId ?? null,
          })
        ) {
          throw new CrudHttpError(404, {
            error: translate('api_keys.errors.notFound', 'Not found'),
          })
        }
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'api_keys.key',
          resourceId: input.id,
          current: record.updatedAt ?? record.createdAt,
          request: ctx.request,
        })
      },
    })
    if (!deleted) {
      throw new CrudHttpError(404, {
        error: translate('api_keys.errors.notFound', 'Not found'),
      })
    }
    return { id: input.id }
  },
  buildLog: async ({ input, ctx, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ApiKeyAuditSnapshot | undefined
    return {
      actionLabel: translate('api_keys.list.success.deleted', 'API key deleted'),
      resourceKind: 'api_keys.key',
      resourceId: input.id,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: before?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      snapshotBefore: before ?? null,
    }
  },
}

registerCommand(createApiKeyCommand)
registerCommand(createPersonalApiKeyCommand)
registerCommand(deleteApiKeyCommand)
