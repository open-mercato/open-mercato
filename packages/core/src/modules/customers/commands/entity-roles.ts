import { LockMode } from '@mikro-orm/core'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLockWithGuards,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerDictionaryEntry, CustomerEntity, CustomerEntityRole } from '../data/entities'
import {
  entityRoleCreateSchema,
  entityRoleUpdateSchema,
  entityRoleDeleteSchema,
  type EntityRoleCreateInput,
  type EntityRoleUpdateInput,
  type EntityRoleDeleteInput,
} from '../data/validators'
import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureSameScope,
  ensureTenantScope,
  extractUndoPayload,
  requireCustomerEntity,
  resolveParentResourceKind,
} from './shared'
import { lockCustomerReferences } from '../lib/customerReferenceLocks'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'

type EntityRoleSnapshot = {
  role: {
    id: string
    entityType: 'company' | 'person'
    entityId: string
    userId: string
    roleType: string
    organizationId: string
    tenantId: string
    updatedAt?: string
  }
  entityKind: 'company' | 'person' | null
}

type EntityRoleUndoPayload = {
  before?: EntityRoleSnapshot | null
  after?: EntityRoleSnapshot | null
  /**
   * True when createEntityRole "undeleted" a previously soft-deleted row
   * instead of inserting a fresh one. Undo must restore that soft-delete
   * state rather than soft-delete the freshly-restored row.
   */
  wasUndelete?: boolean
  /** userId held by the soft-deleted row before undelete; restored on undo. */
  previousUserId?: string | null
  /** deletedAt timestamp held by the soft-deleted row before undelete. */
  previousDeletedAt?: string | null
}

const entityRoleCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'entity_role',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    entityId:
      ctx.entity && typeof ctx.entity === 'object' && 'entityId' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerEntityRole).entityId
        : null,
    entityType:
      ctx.entity && typeof ctx.entity === 'object' && 'entityType' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerEntityRole).entityType
        : null,
    roleType:
      ctx.entity && typeof ctx.entity === 'object' && 'roleType' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerEntityRole).roleType
        : null,
    userId:
      ctx.entity && typeof ctx.entity === 'object' && 'userId' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerEntityRole).userId
        : null,
    ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
  }),
}

function getRoleIdentifiers(role: CustomerEntityRole) {
  return {
    id: role.id,
    organizationId: role.organizationId,
    tenantId: role.tenantId,
  }
}

async function loadEntityRoleSnapshot(
  em: EntityManager,
  id: string,
  scope?: { tenantId?: string | null; organizationId?: string | null },
): Promise<EntityRoleSnapshot | null> {
  const filter: Record<string, unknown> = { id, deletedAt: null }
  if (scope?.tenantId) filter.tenantId = scope.tenantId
  if (scope?.organizationId) filter.organizationId = scope.organizationId
  const role = await findOneWithDecryption(
    em,
    CustomerEntityRole,
    filter,
    undefined,
    { tenantId: scope?.tenantId ?? null, organizationId: scope?.organizationId ?? null },
  )
  if (!role) return null

  const entity = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: role.entityId, tenantId: role.tenantId, deletedAt: null },
    undefined,
    { tenantId: role.tenantId, organizationId: role.organizationId },
  )

  return {
    role: {
      id: role.id,
      entityType: role.entityType as 'company' | 'person',
      entityId: role.entityId,
      userId: role.userId,
      roleType: role.roleType,
      organizationId: role.organizationId,
      tenantId: role.tenantId,
      ...(role.updatedAt instanceof Date ? { updatedAt: role.updatedAt.toISOString() } : {}),
    },
    entityKind: entity?.kind === 'company' || entity?.kind === 'person' ? entity.kind : null,
  }
}

const POSTGRES_UNIQUE_VIOLATION = '23505'
const ACTIVE_ROLE_UNIQUE_CONSTRAINT = 'customer_entity_roles_active_unique'

type TranslateFn = Awaited<ReturnType<typeof resolveTranslations>>['translate']

function isActiveRoleUniqueViolation(error: unknown): boolean {
  const candidates = [
    error,
    error && typeof error === 'object' ? (error as { cause?: unknown }).cause : null,
  ]
  return candidates.some((candidate) => {
    if (!candidate || typeof candidate !== 'object') return false
    const code = (candidate as { code?: unknown }).code
    const constraint = (candidate as { constraint?: unknown }).constraint
    return code === POSTGRES_UNIQUE_VIOLATION && (!constraint || constraint === ACTIVE_ROLE_UNIQUE_CONSTRAINT)
  })
}

async function resolveRoleTypeOrganizationChain(
  em: EntityManager,
  tenantId: string,
  organizationId: string,
): Promise<string[]> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: organizationId, tenant: tenantId, deletedAt: null },
    { fields: ['id', 'ancestorIds'] },
    { tenantId, organizationId },
  )
  const ancestors = Array.isArray(organization?.ancestorIds)
    ? organization.ancestorIds
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter(Boolean)
    : []
  return Array.from(new Set([organizationId, ...ancestors.reverse()]))
}

async function assertRoleTypeConfigured(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  roleType: string,
  translate: TranslateFn,
): Promise<void> {
  const organizationChain = await resolveRoleTypeOrganizationChain(em, scope.tenantId, scope.organizationId)
  const entry = await findOneWithDecryption(
    em,
    CustomerDictionaryEntry,
    {
      tenantId: scope.tenantId,
      organizationId: { $in: organizationChain },
      kind: 'person_company_role',
      value: roleType,
    },
    { fields: ['id'] },
    scope,
  )
  if (entry) return
  const message = translate('customers.errors.invalid_role_type', 'Role type is not configured in the dictionary')
  throw new CrudHttpError(400, { error: message, fieldErrors: { roleType: message } })
}

async function assertAssignableUserExists(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  userId: string,
  translate: TranslateFn,
): Promise<void> {
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, tenantId: scope.tenantId, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (user) return
  const message = translate('customers.errors.invalid_role_user', 'User not found')
  throw new CrudHttpError(400, { error: message, fieldErrors: { userId: message } })
}

const createEntityRoleCommand: CommandHandler<EntityRoleCreateInput, { roleId: string; wasUndelete: boolean; previousUserId: string | null; previousDeletedAt: string | null }> = {
  id: 'customers.entityRoles.create',
  async execute(rawInput, ctx) {
    const parsed = entityRoleCreateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const { translate } = await resolveTranslations()
    const { role, wasUndelete, previousUserId, previousDeletedAt } = await em.transactional(async (em) => {
      await lockCustomerReferences(em, parsed, [parsed.entityId])
      const entity = await requireCustomerEntity(em, parsed.entityId, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, parsed.entityType, 'Customer not found')
      ensureSameScope(entity, parsed.organizationId, parsed.tenantId)
      const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
      await assertRoleTypeConfigured(em, scope, parsed.roleType, translate)
      await assertAssignableUserExists(em, scope, parsed.userId, translate)

      const activeExisting = await findOneWithDecryption(
        em,
        CustomerEntityRole,
        {
          entityType: parsed.entityType,
          entityId: parsed.entityId,
          roleType: parsed.roleType,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          deletedAt: null,
        },
        undefined,
        { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      )
      if (activeExisting) {
        throw new CrudHttpError(409, {
          error: translate('customers.errors.role_already_assigned', 'Role type already assigned for this entity'),
        })
      }

      const softDeleted = await findOneWithDecryption(
        em,
        CustomerEntityRole,
        {
          entityType: parsed.entityType,
          entityId: parsed.entityId,
          roleType: parsed.roleType,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
        },
        undefined,
        { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      )
      let role: CustomerEntityRole
      let wasUndelete = false
      let previousUserId: string | null = null
      let previousDeletedAt: string | null = null
      if (softDeleted) {
        wasUndelete = true
        previousUserId = softDeleted.userId ?? null
        previousDeletedAt = softDeleted.deletedAt instanceof Date ? softDeleted.deletedAt.toISOString() : null
        softDeleted.deletedAt = null
        softDeleted.userId = parsed.userId
        role = softDeleted
      } else {
        role = em.create(CustomerEntityRole, {
          entityType: parsed.entityType,
          entityId: parsed.entityId,
          userId: parsed.userId,
          roleType: parsed.roleType,
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
        })
        em.persist(role)
      }
      try {
        await em.flush()
      } catch (error) {
        if (isActiveRoleUniqueViolation(error)) {
          throw new CrudHttpError(409, {
            error: translate('customers.errors.role_already_assigned', 'Role type already assigned for this entity'),
          })
        }
        throw error
      }
      return { role, wasUndelete, previousUserId, previousDeletedAt }
    })

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })

    return { roleId: role.id, wasUndelete, previousUserId, previousDeletedAt }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager)
    return loadEntityRoleSnapshot(em, result.roleId, {
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    })
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const snapshot = snapshots.after as EntityRoleSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.entityRoles.create', 'Create entity role'),
      resourceKind: 'customers.entityRole',
      resourceId: result.roleId,
      parentResourceKind: resolveParentResourceKind(snapshot?.entityKind),
      parentResourceId: snapshot?.role.entityId ?? null,
      tenantId: snapshot?.role.tenantId ?? null,
      organizationId: snapshot?.role.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot ?? null,
          wasUndelete: result.wasUndelete,
          previousUserId: result.previousUserId,
          previousDeletedAt: result.previousDeletedAt,
        } satisfies EntityRoleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EntityRoleUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const role = await em.transactional(async (em) => {
      await lockCustomerReferences(em, after.role, [after.role.entityId])
      const role = await findOneWithDecryption(
        em,
        CustomerEntityRole,
        { id: after.role.id, tenantId: after.role.tenantId, organizationId: after.role.organizationId, entityId: after.role.entityId },
        undefined,
        { tenantId: after.role.tenantId, organizationId: after.role.organizationId },
      )
      if (!role) return null

      if (payload?.wasUndelete) {
        role.deletedAt = payload.previousDeletedAt ? new Date(payload.previousDeletedAt) : new Date()
        if (payload.previousUserId) role.userId = payload.previousUserId
      } else {
        role.deletedAt = new Date()
      }
      await em.flush()
      return role
    })
    if (!role) return

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'deleted',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<EntityRoleSnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for entity role create' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const role = await em.transactional(async (em) => {
      await lockCustomerReferences(em, after.role, [after.role.entityId])
      let role = await findOneWithDecryption(
        em,
        CustomerEntityRole,
        { id: after.role.id, tenantId: after.role.tenantId, organizationId: after.role.organizationId, entityId: after.role.entityId },
        undefined,
        { tenantId: after.role.tenantId, organizationId: after.role.organizationId },
      )
      if (!role) {
        role = em.create(CustomerEntityRole, {
          id: after.role.id,
          entityType: after.role.entityType,
          entityId: after.role.entityId,
          userId: after.role.userId,
          roleType: after.role.roleType,
          organizationId: after.role.organizationId,
          tenantId: after.role.tenantId,
        })
        em.persist(role)
      } else {
        role.deletedAt = null
        role.userId = after.role.userId
      }
      await em.flush()
      return role
    })

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })

    return {
      roleId: role.id,
      wasUndelete: false,
      previousUserId: null,
      previousDeletedAt: null,
    }
  },
}

function stageRoleUserUpdate(role: CustomerEntityRole, userId: string): number {
  const previousUpdatedAtMs = role.updatedAt instanceof Date ? role.updatedAt.getTime() : 0
  if (role.userId !== userId) {
    role.userId = userId
    role.updatedAt = new Date(Math.max(Date.now(), previousUpdatedAtMs + 1))
  }
  return previousUpdatedAtMs
}

async function ensureRoleUpdatedAtAdvanced(
  em: EntityManager,
  role: CustomerEntityRole,
  scope: { tenantId: string; organizationId: string },
  previousUpdatedAtMs: number,
  didChange: boolean,
): Promise<void> {
  if (!didChange || !(role.updatedAt instanceof Date)) return
  // MikroORM v7 runs prop.onUpdate (() => new Date()) during flush(), which can
  // snap updatedAt back to previousUpdatedAtMs inside the same millisecond.
  if (role.updatedAt.getTime() > previousUpdatedAtMs) return
  await em.nativeUpdate(
    CustomerEntityRole,
    { id: role.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { updatedAt: new Date(previousUpdatedAtMs + 1) },
  )
}

const updateEntityRoleCommand: CommandHandler<EntityRoleUpdateInput, { roleId: string }> = {
  id: 'customers.entityRoles.update',
  async prepare(rawInput, ctx) {
    const parsed = entityRoleUpdateSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadEntityRoleSnapshot(em, parsed.id, {
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = entityRoleUpdateSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { translate } = await resolveTranslations()
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    let role!: CustomerEntityRole
    let previousUpdatedAtMs = 0
    let didChange = false

    await withAtomicFlush(
      em,
      [
        async () => {
          const storedRole = await findOneWithDecryption(
            em,
            CustomerEntityRole,
            { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId, deletedAt: null },
            undefined,
            scope,
          )
          if (!storedRole) {
            throw notFound(translate('customers.errors.role_not_found', 'Role not found'))
          }
          await lockCustomerReferences(em, storedRole, [storedRole.entityId])
          const currentRole = await findOneWithDecryption(
            em,
            CustomerEntityRole,
            { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId, deletedAt: null },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (!currentRole) {
            throw notFound(translate('customers.errors.role_not_found', 'Role not found'))
          }
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: 'customers.entityRole',
            resourceId: currentRole.id,
            current: currentRole.updatedAt,
            request: ctx.request,
          })
          await assertAssignableUserExists(em, scope, parsed.userId, translate)

          role = currentRole
          didChange = role.userId !== parsed.userId
          previousUpdatedAtMs = stageRoleUserUpdate(role, parsed.userId)
        },
        () => ensureRoleUpdatedAtAdvanced(em, role, scope, previousUpdatedAtMs, didChange),
      ],
      { transaction: true, label: 'customers.entityRoles.update' },
    )

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })

    return { roleId: role.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.container.resolve('em') as EntityManager
    return loadEntityRoleSnapshot(em, result.roleId, {
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    })
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as EntityRoleSnapshot | undefined
    const after = snapshots.after as EntityRoleSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.entityRoles.update', 'Update entity role'),
      resourceKind: 'customers.entityRole',
      resourceId: result.roleId,
      parentResourceKind: resolveParentResourceKind(after?.entityKind ?? before?.entityKind),
      parentResourceId: after?.role.entityId ?? before?.role.entityId ?? null,
      tenantId: after?.role.tenantId ?? before?.role.tenantId ?? null,
      organizationId: after?.role.organizationId ?? before?.role.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: {
          before: before ?? null,
          after: after ?? null,
        } satisfies EntityRoleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EntityRoleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: before.role.tenantId, organizationId: before.role.organizationId }
    let restoredRole: CustomerEntityRole | null = null
    let previousUpdatedAtMs = 0
    let didChange = false

    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCustomerReferences(em, before.role, [before.role.entityId])
          const role = await findOneWithDecryption(
            em,
            CustomerEntityRole,
            { id: before.role.id, tenantId: before.role.tenantId, organizationId: before.role.organizationId, entityId: before.role.entityId, deletedAt: null },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (!role) return
          const currentUpdatedAtMs = role.updatedAt instanceof Date ? role.updatedAt.getTime() : null
          const expectedUpdatedAtMs = after?.role.updatedAt ? Date.parse(after.role.updatedAt) : Number.NaN
          const versionMismatch =
            Number.isFinite(expectedUpdatedAtMs)
            && currentUpdatedAtMs !== null
            && expectedUpdatedAtMs !== currentUpdatedAtMs
          const assigneeMismatch = Boolean(after?.role.userId && role.userId !== after.role.userId)
          if (versionMismatch || assigneeMismatch) {
            const currentIso = currentUpdatedAtMs !== null
              ? new Date(currentUpdatedAtMs).toISOString()
              : (after?.role.updatedAt ?? new Date().toISOString())
            const expectedIso = Number.isFinite(expectedUpdatedAtMs)
              ? new Date(expectedUpdatedAtMs).toISOString()
              : currentIso
            throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentIso, expectedIso))
          }

          restoredRole = role
          didChange = role.userId !== before.role.userId
          previousUpdatedAtMs = stageRoleUserUpdate(role, before.role.userId)
        },
        async () => {
          if (!restoredRole) return
          await ensureRoleUpdatedAtAdvanced(em, restoredRole, scope, previousUpdatedAtMs, didChange)
        },
      ],
      { transaction: true, label: 'customers.entityRoles.update.undo' },
    )
    if (!restoredRole) return

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'updated',
      entity: restoredRole,
      identifiers: getRoleIdentifiers(restoredRole),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })
  },
  redo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EntityRoleUndoPayload>(logEntry)
    const after = resolveRedoSnapshot<EntityRoleSnapshot>(logEntry) ?? payload?.after ?? null
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for entity role update' })
    }
    const before = payload?.before ?? null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: after.role.tenantId, organizationId: after.role.organizationId }
    const { translate } = await resolveTranslations()
    let role!: CustomerEntityRole
    let previousUpdatedAtMs = 0
    let didChange = false

    await withAtomicFlush(
      em,
      [
        async () => {
          await lockCustomerReferences(em, after.role, [after.role.entityId])
          const currentRole = await findOneWithDecryption(
            em,
            CustomerEntityRole,
            { id: after.role.id, tenantId: after.role.tenantId, organizationId: after.role.organizationId, entityId: after.role.entityId, deletedAt: null },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (!currentRole) {
            throw notFound(translate('customers.errors.role_not_found', 'Role not found'))
          }
          if (before?.role.userId && currentRole.userId !== before.role.userId) {
            const currentIso = currentRole.updatedAt instanceof Date
              ? currentRole.updatedAt.toISOString()
              : new Date().toISOString()
            throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentIso, currentIso))
          }
          await assertAssignableUserExists(em, scope, after.role.userId, translate)

          role = currentRole
          didChange = role.userId !== after.role.userId
          previousUpdatedAtMs = stageRoleUserUpdate(role, after.role.userId)
        },
        () => ensureRoleUpdatedAtAdvanced(em, role, scope, previousUpdatedAtMs, didChange),
      ],
      { transaction: true, label: 'customers.entityRoles.update.redo' },
    )

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })

    return { roleId: role.id }
  },
}

const deleteEntityRoleCommand: CommandHandler<EntityRoleDeleteInput, { roleId: string }> = {
  id: 'customers.entityRoles.delete',
  async prepare(rawInput, ctx) {
    const parsed = entityRoleDeleteSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadEntityRoleSnapshot(em, parsed.id, {
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = entityRoleDeleteSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const role = await em.transactional(async (em) => {
      const role = await findOneWithDecryption(
        em,
        CustomerEntityRole,
        { id: parsed.id, tenantId: parsed.tenantId, organizationId: parsed.organizationId, deletedAt: null },
        undefined,
        { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
      )
      if (!role) {
        const { translate } = await resolveTranslations()
        throw notFound(translate('customers.errors.role_not_found', 'Role not found'))
      }

      await lockCustomerReferences(em, role, [role.entityId])
      role.deletedAt = new Date()
      await em.flush()
      return role
    })

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })

    return { roleId: role.id }
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as EntityRoleSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.entityRoles.delete', 'Delete entity role'),
      resourceKind: 'customers.entityRole',
      resourceId: result.roleId,
      parentResourceKind: resolveParentResourceKind(before?.entityKind),
      parentResourceId: before?.role.entityId ?? null,
      tenantId: before?.role.tenantId ?? null,
      organizationId: before?.role.organizationId ?? null,
      snapshotBefore: before ?? null,
      payload: {
        undo: {
          before: before ?? null,
        } satisfies EntityRoleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<EntityRoleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const role = await em.transactional(async (em) => {
      await lockCustomerReferences(em, before.role, [before.role.entityId])
      const entity = await requireCustomerEntity(
        em,
        before.role.entityId,
        { tenantId: before.role.tenantId, organizationId: before.role.organizationId },
        before.role.entityType,
        'Customer not found',
      )
      ensureSameScope(entity, before.role.organizationId, before.role.tenantId)

      let role = await findOneWithDecryption(
        em,
        CustomerEntityRole,
        { id: before.role.id, tenantId: before.role.tenantId, organizationId: before.role.organizationId, entityId: before.role.entityId },
        undefined,
        { tenantId: before.role.tenantId, organizationId: before.role.organizationId },
      )
      if (!role) {
        role = em.create(CustomerEntityRole, {
          id: before.role.id,
          entityType: before.role.entityType,
          entityId: before.role.entityId,
          userId: before.role.userId,
          roleType: before.role.roleType,
          organizationId: before.role.organizationId,
          tenantId: before.role.tenantId,
        })
        em.persist(role)
      } else {
        role.userId = before.role.userId
        role.roleType = before.role.roleType
        role.deletedAt = null
      }
      await em.flush()
      return role
    })

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'created',
      entity: role,
      identifiers: getRoleIdentifiers(role),
      syncOrigin: ctx.syncOrigin,
      events: entityRoleCrudEvents,
      indexer: { entityType: 'customers:entity_role' },
    })
  },
}

registerCommand(createEntityRoleCommand)
registerCommand(updateEntityRoleCommand)
registerCommand(deleteEntityRoleCommand)
