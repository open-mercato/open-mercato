import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createApiKey, deleteApiKey } from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { isOrganizationAccessAllowed } from '@open-mercato/shared/lib/auth/organizationAccess'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isSelectionRejectedByFeatureScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Role } from '@open-mercato/core/modules/auth/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { assertActorCanGrantRoles } from '@open-mercato/core/modules/auth/lib/grantChecks'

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
  roles: Array<{ id: string; name: string | null }>
}

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.toLowerCase() : null
}

function assertValidCommandOrganizationSelection(
  scope: OrganizationScope | null | undefined,
  translate: (key: string, fallback?: string) => string,
): void {
  if (!scope?.selectionRejected) return
  if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
    throw new CrudHttpError(403, {
      error: translate('api.errors.forbidden', 'Forbidden'),
    })
  }
  throw new CrudHttpError(422, {
    error: translate(
      'api.errors.organizationSelectionInvalid',
      'Your selected organization is no longer available. Please re-select an organization and try again.',
    ),
    code: 'organization_selection_invalid',
  })
}

export const createApiKeyCommand: CommandHandler<CreateApiKeyCommandInput, CreateApiKeyCommandResult> = {
  id: 'api_keys.keys.create',
  isUndoable: false,
  async execute(input, ctx) {
    const { translate } = await resolveTranslations()
    assertValidCommandOrganizationSelection(ctx.organizationScope, translate)
    const em = ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
    const rbacService = ctx.container.resolve('rbacService') as RbacService
    const isSuperAdmin = await resolveIsSuperAdmin(ctx)
    const allowedOrganizationIds = ctx.organizationScope ? ctx.organizationScope.allowedIds : []
    const normalizedAllowedIds = Array.isArray(allowedOrganizationIds)
      ? allowedOrganizationIds.map((id) => id.toLowerCase())
      : allowedOrganizationIds
    const normalizedOrganizationId = normalizeOrganizationId(input.organizationId)
    if (
      (!isSuperAdmin && isExplicitlyEmptyOrganizationScope(ctx.organizationScope))
      || !isOrganizationAccessAllowed({
        isSuperAdmin,
        allowedOrganizationIds: normalizedAllowedIds,
        targetOrganizationId: normalizedOrganizationId,
      })
    ) {
      throw new CrudHttpError(403, {
        error: translate('api_keys.errors.organizationOutOfScope', 'Organization out of scope'),
      })
    }
    let lockedRoles: Role[] = []
    const { record, secret } = await createApiKey(em, {
      name: input.name,
      description: input.description ?? null,
      tenantId: input.tenantId,
      organizationId: normalizedOrganizationId,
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
          organizationId: normalizedOrganizationId,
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
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('api_keys.list.success.created', 'API key created'),
      resourceKind: 'api_keys.key',
      tenantId: input.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input.organizationId,
    }
  },
}

export const deleteApiKeyCommand: CommandHandler<DeleteApiKeyInput, { id: string }> = {
  id: 'api_keys.keys.delete',
  isUndoable: false,
  async execute(input, ctx) {
    const { translate } = await resolveTranslations()
    const tenantId = ctx.auth?.tenantId ?? null
    if (!tenantId) {
      throw new CrudHttpError(400, {
        error: translate('api_keys.errors.tenantRequired', 'Tenant context required'),
      })
    }
    assertValidCommandOrganizationSelection(ctx.organizationScope, translate)
    const em = ctx.transactionalEm ?? ctx.container.resolve('em') as EntityManager
    const isSuperAdmin = await resolveIsSuperAdmin(ctx)
    const allowedOrganizationIds = ctx.organizationScope ? ctx.organizationScope.allowedIds : []
    const normalizedAllowedIds = Array.isArray(allowedOrganizationIds)
      ? allowedOrganizationIds.map((id) => id.trim().toLowerCase())
      : allowedOrganizationIds
    const normalizedTenantId = tenantId.trim().toLowerCase()
    const emptyScope = !isSuperAdmin && isExplicitlyEmptyOrganizationScope(ctx.organizationScope)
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
          emptyScope
          || record.tenantId?.trim().toLowerCase() !== normalizedTenantId
          || !isOrganizationAccessAllowed({
            isSuperAdmin,
            allowedOrganizationIds: normalizedAllowedIds,
            targetOrganizationId: normalizeOrganizationId(record.organizationId),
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
  buildLog: async ({ input, ctx }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('api_keys.list.success.deleted', 'API key deleted'),
      resourceKind: 'api_keys.key',
      resourceId: input.id,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? null,
    }
  },
}

registerCommand(createApiKeyCommand)
registerCommand(deleteApiKeyCommand)
